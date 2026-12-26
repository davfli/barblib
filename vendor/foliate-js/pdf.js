const pdfjsPath = path => new URL(`vendor/pdfjs/${path}`, import.meta.url).toString()

import './vendor/pdfjs/pdf.mjs'
const pdfjsLib = globalThis.pdfjsLib
pdfjsLib.GlobalWorkerOptions.workerSrc = pdfjsPath('pdf.worker.mjs')

const fetchText = async url => await (await fetch(url)).text()

// https://raw.githubusercontent.com/mozilla/pdf.js/refs/tags/v5.5.207/web/text_layer_builder.css
const textLayerBuilderCSS = await fetchText(pdfjsPath('text_layer_builder.css'))

// https://raw.githubusercontent.com/mozilla/pdf.js/refs/tags/v5.5.207/web/annotation_layer_builder.css
const annotationLayerBuilderCSS = await fetchText(pdfjsPath('annotation_layer_builder.css'))

// the canvas must be in the `PDFDocument`'s `ownerDocument`
// (`globalThis.document` by default); that's where the fonts are loaded
// barbLib: strongly zoomed pages are drawn at most this big (then stretched a
// little), because a canvas takes 4 bytes per pixel and e-readers have little memory
const MAX_PIXELS = 16e6
const pixelsOf = (page, scale) => {
    const { width, height } = page.getViewport({ scale })
    return Math.min(MAX_PIXELS, width * height)
}
const paint = async (page, scale) => {
    const full = page.getViewport({ scale })
    const quality = Math.min(1, Math.sqrt(MAX_PIXELS / (full.width * full.height)))
    const viewport = quality < 1 ? page.getViewport({ scale: scale * quality }) : full
    const canvas = document.createElement('canvas')
    canvas.height = viewport.height
    canvas.width = viewport.width
    if (quality < 1) fitCanvas(canvas, full)
    await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise
    return canvas
}
const fitCanvas = (canvas, { width, height }) =>
    Object.assign(canvas.style, { width: `${width}px`, height: `${height}px` })

// barbLib: draw the pages around the current one in the background, so turning
// a page shows a finished page instead of decoding and drawing it on the spot
// (scanned books take ~0.5 s per page). Only pages near the reader are kept.
const whenIdle = () => new Promise(resolve =>
    globalThis.requestIdleCallback ? requestIdleCallback(resolve, { timeout: 250 }) : setTimeout(resolve, 30))

const createPrerenderer = pdf => {
    const jobs = new Map()    // "page@scale" -> Promise<canvas> (started)
    let queue = []            // [page, scale] waiting to start
    let running = false
    let closed = false
    const key = (n, scale) => `${n}@${scale.toFixed(4)}`
    const pump = async () => {
        running = true
        while (queue.length && !closed) {
            const [n, scale] = queue.shift()
            const k = key(n, scale)
            if (jobs.has(k)) continue
            await whenIdle()
            if (closed) break
            const job = pdf.getPage(n).then(page => paint(page, scale))
            jobs.set(k, job)
            await job.catch(() => jobs.delete(k))
        }
        running = false
    }
    return {
        /** A started (or finished) background render of this page, if any. */
        take(n, scale) {
            const k = key(n, scale)
            const job = jobs.get(k)
            if (job) jobs.delete(k)
            queue = queue.filter(([m, s]) => key(m, s) !== k)
            return job ?? null
        },
        /** After showing page n: prepare the next pages (and the previous one). */
        around(n, scale, pixels) {
            // big (zoomed) pages: prepare fewer of them
            const ahead = Math.max(1, Math.min(3, Math.floor(24e6 / pixels)))
            const want = [n + 1, n + 2, n + 3].slice(0, ahead)
            if (ahead === 3) want.push(n - 1)
            for (const k of [...jobs.keys()]) {
                const m = Number(k.split('@')[0])
                const near = ahead === 3 ? m >= n - 2 && m <= n + 5 : want.includes(m)
                if (!near || !k.endsWith(`@${scale.toFixed(4)}`)) jobs.delete(k)
            }
            queue = want
                .filter(m => m >= 1 && m <= pdf.numPages && !jobs.has(key(m, scale)))
                .map(m => [m, scale])
            if (!running) pump()
        },
        close() { closed = true; queue = []; jobs.clear() },
    }
}

const latest = new WeakMap()   // doc -> number of its newest render (zooming quickly starts several)

const render = async (page, doc, zoom, prerender) => {
    const turn = (latest.get(doc) ?? 0) + 1
    latest.set(doc, turn)
    const outdated = () => latest.get(doc) !== turn
    const scale = zoom * devicePixelRatio
    doc.documentElement.style.transform = `scale(${1 / devicePixelRatio})`
    doc.documentElement.style.transformOrigin = 'top left'
    doc.documentElement.style.setProperty('--scale-factor', scale)
    const viewport = page.getViewport({ scale })

    // while the sharp version is being drawn, stretch the one on screen
    const old = doc.querySelector('#canvas canvas')
    if (old) fitCanvas(old, viewport)

    const ready = prerender?.take(page.pageNumber, scale)
    const canvas = (ready && await ready.catch(() => null)) ?? await paint(page, scale)
    if (outdated()) return
    doc.querySelector('#canvas').replaceChildren(doc.adoptNode(canvas))
    prerender?.around(page.pageNumber, scale, pixelsOf(page, scale))

    // a fresh text layer each time, or zooming would stack them up
    const container = doc.querySelector('.textLayer').cloneNode(false)
    doc.querySelector('.textLayer').replaceWith(container)
    const textLayer = new pdfjsLib.TextLayer({
        textContentSource: await page.streamTextContent(),
        container, viewport,
    })
    await textLayer.render()
    if (outdated()) return

    // hide "offscreen" canvases appended to docuemnt when rendering text layer
    // https://github.com/mozilla/pdf.js/blob/642b9a5ae67ef642b9a8808fd9efd447e8c350e2/web/pdf_viewer.css#L51-L58
    for (const canvas of document.querySelectorAll('.hiddenCanvasElement'))
        Object.assign(canvas.style, {
            position: 'absolute',
            top: '0',
            left: '0',
            width: '0',
            height: '0',
            display: 'none',
        })

    // fix text selection
    // https://github.com/mozilla/pdf.js/blob/642b9a5ae67ef642b9a8808fd9efd447e8c350e2/web/text_layer_builder.js#L105-L107
    const endOfContent = document.createElement('div')
    endOfContent.className = 'endOfContent'
    container.append(endOfContent)
    // TODO: this only works in Firefox; see https://github.com/mozilla/pdf.js/pull/17923
    container.onpointerdown = () => container.classList.add('selecting')
    container.onpointerup = () => container.classList.remove('selecting')

    const div = doc.querySelector('.annotationLayer')
    div.replaceChildren()
    const linkService = {
        goToDestination: () => {},
        getDestinationHash: dest => JSON.stringify(dest),
        addLinkAttributes: (link, url) => link.href = url,
    }
    await new pdfjsLib.AnnotationLayer({ page, viewport, div, linkService })
        .render({ annotations: await page.getAnnotations() })
}

const renderPage = async (page, getImageBlob, prerender) => {
    const viewport = page.getViewport({ scale: 1 })
    if (getImageBlob) {
        const canvas = document.createElement('canvas')
        canvas.height = viewport.height
        canvas.width = viewport.width
        const canvasContext = canvas.getContext('2d')
        await page.render({ canvasContext, viewport }).promise
        return new Promise(resolve => canvas.toBlob(resolve))
    }
    const src = URL.createObjectURL(new Blob([`
        <!DOCTYPE html>
        <html lang="en">
        <meta charset="utf-8">
        <meta name="viewport" content="width=${viewport.width}, height=${viewport.height}">
        <style>
        html, body {
            margin: 0;
            padding: 0;
        }
        /*
        https://github.com/mozilla/pdf.js/commit/bd05b255fabfc313b194bfe9a17ccded4d90fb5a
        */
        :root {
          --user-unit: 1;
          --total-scale-factor: calc(var(--scale-factor) * var(--user-unit));
          --scale-round-x: 1px;
          --scale-round-y: 1px;
        }
        ${textLayerBuilderCSS}
        ${annotationLayerBuilderCSS}
        </style>
        <div id="canvas"></div>
        <div class="textLayer"></div>
        <div class="annotationLayer"></div>
    `], { type: 'text/html' }))
    const onZoom = ({ doc, scale }) => render(page, doc, scale, prerender)
    return { src, onZoom }
}

const makeTOCItem = item => ({
    label: item.title,
    href: JSON.stringify(item.dest),
    subitems: item.items.length ? item.items.map(makeTOCItem) : null,
})

export const makePDF = async file => {
    const transport = new pdfjsLib.PDFDataRangeTransport(file.size, [])
    transport.requestDataRange = (begin, end) => {
        file.slice(begin, end).arrayBuffer().then(chunk => {
            transport.onDataRange(begin, chunk)
        })
    }
    const pdf = await pdfjsLib.getDocument({
        range: transport,
        cMapUrl: pdfjsPath('cmaps/'),
        standardFontDataUrl: pdfjsPath('standard_fonts/'),
        // barbLib: decoders for JBIG2 / JPEG 2000 scans and colour profiles
        // (without them scanned books render as blank pages)
        wasmUrl: pdfjsPath('wasm/'),
        iccUrl: pdfjsPath('iccs/'),
        isEvalSupported: false,
    }).promise

    const book = { rendition: { layout: 'pre-paginated' } }

    const { metadata, info } = await pdf.getMetadata() ?? {}
    // TODO: for better results, parse `metadata.getRaw()`
    book.metadata = {
        title: metadata?.get('dc:title') ?? info?.Title,
        author: metadata?.get('dc:creator') ?? info?.Author,
        contributor: metadata?.get('dc:contributor'),
        description: metadata?.get('dc:description') ?? info?.Subject,
        language: metadata?.get('dc:language'),
        publisher: metadata?.get('dc:publisher'),
        subject: metadata?.get('dc:subject'),
        identifier: metadata?.get('dc:identifier'),
        source: metadata?.get('dc:source'),
        rights: metadata?.get('dc:rights'),
    }

    const outline = await pdf.getOutline()
    book.toc = outline?.map(makeTOCItem)

    const cache = new Map()
    const prerender = createPrerenderer(pdf)
    book.sections = Array.from({ length: pdf.numPages }).map((_, i) => ({
        id: i,
        load: async () => {
            const cached = cache.get(i)
            if (cached) return cached
            const url = await renderPage(await pdf.getPage(i + 1), false, prerender)
            cache.set(i, url)
            return url
        },
        size: 1000,
    }))
    book.isExternal = uri => /^\w+:/i.test(uri)
    book.resolveHref = async href => {
        const parsed = JSON.parse(href)
        const dest = typeof parsed === 'string'
            ? await pdf.getDestination(parsed) : parsed
        const index = await pdf.getPageIndex(dest[0])
        return { index }
    }
    book.splitTOCHref = async href => {
        const parsed = JSON.parse(href)
        const dest = typeof parsed === 'string'
            ? await pdf.getDestination(parsed) : parsed
        const index = await pdf.getPageIndex(dest[0])
        return [index, null]
    }
    book.getTOCFragment = doc => doc.documentElement
    /**
     * barbLib: where the text sits on a page, as fractions of its width
     * ({ left, right }), or null without (enough) text. Used to fill the screen
     * with the text block instead of the margins.
     */
    const boxes = new Map()
    book.getTextBox = i => {
        if (!boxes.has(i)) boxes.set(i, (async () => {
            const page = await pdf.getPage(i + 1)
            const viewport = page.getViewport({ scale: 1 })
            const { items } = await page.getTextContent()
            const runs = []
            for (const { str, width, transform: [, b, , , x, y] } of items) {
                const chars = str?.trim().length
                if (!chars || Math.abs(b) > 0.01) continue // skip rotated text
                const [x1] = viewport.convertToViewportPoint(x, y)
                const [x2] = viewport.convertToViewportPoint(x + width, y)
                runs.push([Math.min(x1, x2), Math.max(x1, x2), chars])
            }
            const total = runs.reduce((n, r) => n + r[2], 0)
            if (total < 200) return null
            // ignore the outermost 1% (page numbers, chapter tabs in the margin)
            const edge = (list, i) => {
                let seen = 0
                for (const r of list) if ((seen += r[2]) > total * 0.01) return r[i]
            }
            const left = edge([...runs].sort((p, q) => p[0] - q[0]), 0) / viewport.width
            const right = edge([...runs].sort((p, q) => q[1] - p[1]), 1) / viewport.width
            return right - left > 0.2 ? { left: Math.max(0, left), right: Math.min(1, right) } : null
        })().catch(() => null))
        return boxes.get(i)
    }
    book.getCover = async () => renderPage(await pdf.getPage(1), true)
    book.destroy = () => { prerender.close(); pdf.destroy() }
    return book
}
