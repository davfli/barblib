const parseViewport = str => str
    ?.split(/[,;\s]/) // NOTE: technically, only the comma is valid
    ?.filter(x => x)
    ?.map(x => x.split('=').map(x => x.trim()))

const getViewport = (doc, viewport) => {
    // use `viewBox` for SVG
    if (doc.documentElement.localName === 'svg') {
        const [, , width, height] = doc.documentElement
            .getAttribute('viewBox')?.split(/\s/) ?? []
        return { width, height }
    }

    // get `viewport` `meta` element
    const meta = parseViewport(doc.querySelector('meta[name="viewport"]')
        ?.getAttribute('content'))
    if (meta) return Object.fromEntries(meta)

    // fallback to book's viewport
    if (typeof viewport === 'string') return parseViewport(viewport)
    if (viewport?.width && viewport.height) return viewport

    // if no viewport (possibly with image directly in spine), get image size
    const img = doc.querySelector('img')
    if (img) return { width: img.naturalWidth, height: img.naturalHeight }

    // just show *something*, i guess...
    console.warn(new Error('Missing viewport properties'))
    return { width: 1000, height: 2000 }
}

export class FixedLayout extends HTMLElement {
    static observedAttributes = ['zoom']
    #root = this.attachShadow({ mode: 'closed' })
    #observer = new ResizeObserver(() => this.#factor
        ? this.#holding(() => this.#render()) : this.#render())
    #spreads
    #index = -1
    defaultViewport
    spread
    #portrait = false
    #left
    #right
    #center
    #side
    #zoom
    // barbLib zoom mode: one page at a time, #factor x the width of the screen,
    // freely scrollable; null = normal mode (whole page / spread on screen)
    #factor = null
    #keepX = 0            // horizontal position to reopen the next page at (0..1 of the page)
    openAtEnd = false     // next page opens at its bottom (paging backwards by screens)
    getTextBox = null     // async index => { left, right } (0..1): where the text sits, or null
    fitText = false       // line the text block up with the screen on every page
    #box = null           // text box of the page on screen
    #jumped = false       // moved on to another column of this page
    constructor() {
        super()

        const sheet = new CSSStyleSheet()
        this.#root.adoptedStyleSheets = [sheet]
        sheet.replaceSync(`:host {
            width: 100%;
            height: 100%;
            display: flex;
            justify-content: center;
            align-items: center;
            overflow: auto;
        }
        :host([data-zoomed]) {
            touch-action: pan-x pan-y;
            justify-content: flex-start; /* centered = left edge unreachable */
            overflow-y: scroll;
            scrollbar-gutter: stable;
        }`)

        this.#observer.observe(this)
    }
    attributeChangedCallback(name, _, value) {
        switch (name) {
            case 'zoom':
                this.#zoom = value !== 'fit-width' && value !== 'fit-page'
                    ? parseFloat(value) : value
                this.#render()
                break
        }
    }
    async #createFrame({ index, src: srcOption }) {
        const srcOptionIsString = typeof srcOption === 'string'
        const src = srcOptionIsString ? srcOption : srcOption?.src
        const onZoom = srcOptionIsString ? null : srcOption?.onZoom
        const element = document.createElement('div')
        element.setAttribute('dir', 'ltr')
        const iframe = document.createElement('iframe')
        element.append(iframe)
        Object.assign(iframe.style, {
            border: '0',
            display: 'none',
            overflow: 'hidden',
        })
        // `allow-scripts` is needed for events because of WebKit bug
        // https://bugs.webkit.org/show_bug.cgi?id=218086
        iframe.setAttribute('sandbox', 'allow-same-origin allow-scripts')
        iframe.setAttribute('scrolling', 'no')
        iframe.setAttribute('part', 'filter')
        this.#root.append(element)
        if (!src) return { blank: true, element, iframe }
        return new Promise(resolve => {
            iframe.addEventListener('load', () => {
                const doc = iframe.contentDocument
                this.dispatchEvent(new CustomEvent('load', { detail: { doc, index } }))
                const { width, height } = getViewport(doc, this.defaultViewport)
                resolve({
                    element, iframe,
                    width: parseFloat(width),
                    height: parseFloat(height),
                    onZoom,
                })
            }, { once: true })
            iframe.src = src
        })
    }
    #render(side = this.#side) {
        if (!side) return
        const left = this.#left ?? {}
        const right = this.#center ?? this.#right ?? {}
        const target = side === 'left' ? left : right
        const { width, height } = this.getBoundingClientRect()
        const portrait = this.spread !== 'both' && this.spread !== 'portrait'
            && height > width
        this.#portrait = portrait
        const blankWidth = left.width ?? right.width ?? 0
        const blankHeight = left.height ?? right.height ?? 0

        const scale = this.#factor
            ? (this.clientWidth || width) / (target.width ?? blankWidth) * this.#factor
            : typeof this.#zoom === 'number' && !isNaN(this.#zoom)
            ? this.#zoom
            : (this.#zoom === 'fit-width'
                ? (portrait || this.#center
                    ? width / (target.width ?? blankWidth)
                    : width / ((left.width ?? blankWidth) + (right.width ?? blankWidth)))
                : (portrait || this.#center
                    ? Math.min(
                        width / (target.width ?? blankWidth),
                        height / (target.height ?? blankHeight))
                    : Math.min(
                        width / ((left.width ?? blankWidth) + (right.width ?? blankWidth)),
                        height / Math.max(
                            left.height ?? blankHeight,
                            right.height ?? blankHeight)))
            ) || 1

        const transform = frame => {
            let { element, iframe, width, height, blank, onZoom } = frame
            if (!iframe) return
            // barbLib: only redraw when the size really changed
            const drawn = `${scale}@${devicePixelRatio}`
            if (onZoom && frame.drawn !== drawn) {
                frame.drawn = drawn
                onZoom({ doc: frame.iframe.contentDocument, scale })
            }
            const iframeScale = onZoom ? scale : 1
            Object.assign(iframe.style, {
                width: `${width * iframeScale}px`,
                height: `${height * iframeScale}px`,
                transform: onZoom ? 'none' : `scale(${scale})`,
                transformOrigin: 'top left',
                display: blank ? 'none' : 'block',
            })
            Object.assign(element.style, {
                width: `${(width ?? blankWidth) * scale}px`,
                height: `${(height ?? blankHeight) * scale}px`,
                overflow: 'hidden',
                display: 'block',
                flexShrink: '0',
                marginBlock: 'auto',
                // centers a page narrower than the screen
                marginInline: this.#factor ? 'auto' : '',
            })
            if (portrait && frame !== target) {
                element.style.display = 'none'
            }
        }
        if (this.#center) {
            transform(this.#center)
        } else {
            transform(left)
            transform(right)
        }
    }
    async #showSpread({ left, right, center, side, atEnd }) {
        this.#rememberX()
        this.#root.replaceChildren()
        this.#left = null
        this.#right = null
        this.#center = null
        if (center) {
            const [frame, box] = await Promise.all([this.#createFrame(center),
                this.#factor ? this.getTextBox?.(center.index) : null])
            this.#center = frame
            this.#box = box ?? null
            this.#side = 'center'
            this.#render()
            if (this.#factor) this.#place(atEnd)
        } else {
            this.#left = await this.#createFrame(left)
            this.#right = await this.#createFrame(right)
            this.#side = this.#left.blank ? 'right'
                : this.#right.blank ? 'left' : side
            this.#render()
        }
    }
    #goLeft() {
        if (this.#center || this.#left?.blank) return
        if (this.#portrait && this.#left?.element?.style?.display === 'none') {
            this.#side = 'left'
            this.#render()
            this.#reportLocation('page')
            return true
        }
    }
    #goRight() {
        if (this.#center || this.#right?.blank) return
        if (this.#portrait && this.#right?.element?.style?.display === 'none') {
            this.#side = 'right'
            this.#render()
            this.#reportLocation('page')
            return true
        }
    }
    // ---------------- barbLib: zoom mode ----------------
    get zoomFactor() { return this.#factor }
    get #page() { return this.#center?.element }
    /** Switch zoom mode on (factor: 1 = page as wide as the screen) or off (null). */
    async setZoomMode(factor) {
        const was = this.#factor
        const index = this.#index < 0 ? -1 : this.index
        this.#factor = factor || null
        this.toggleAttribute('data-zoomed', !!this.#factor)
        if (!!was === !!this.#factor) return this.zoomTo(factor)
        this.#openX = null
        this.#keepX = 0
        this.#makeSpreads()
        this.#index = -1
        if (index >= 0) await this.goTo({ index })
    }
    /** Change the zoom; the spot at x/y (screen coordinates) stays where it is. */
    zoomTo(factor, at) {
        if (!this.#factor || !factor) return
        this.#holding(() => { this.#factor = factor; this.#render() }, at)
        this.#openX = null
    }
    /** Live preview while pinching (null ends it). */
    pinch(ratio, at) {
        const page = this.#page
        if (!page) return
        if (ratio == null) { page.style.transform = ''; return }
        const r = page.getBoundingClientRect()
        if (!page.style.transform)
            page.style.transformOrigin = `${at.x - r.left}px ${at.y - r.top}px`
        page.style.transform = `scale(${ratio})`
    }
    #holding(change, at) {
        const page = this.#page
        if (!page) return change()
        const host = this.getBoundingClientRect()
        // without a pinch point: hold the left edge, where the lines start
        const { x, y } = at ?? { x: host.left + this.clientWidth * 0.02, y: host.top + 1 }
        const a = page.getBoundingClientRect()
        const u = (x - a.left) / (a.width || 1), v = (y - a.top) / (a.height || 1)
        change()
        const b = page.getBoundingClientRect()
        this.scrollBy({ left: b.left + u * b.width - x, top: b.top + v * b.height - y, behavior: 'instant' })
    }
    #openX = null         // where this page was opened horizontally (px)
    // Next page reopens at the same horizontal spot, unless you had moved on to
    // another column: then it starts where this page started.
    #rememberX() {
        const w = this.#page?.offsetWidth
        if (!this.#factor || !w) return
        const moved = this.#openX != null
            && Math.abs(this.scrollLeft - this.#openX) > this.clientWidth * 0.35
        this.#keepX = (moved ? this.#openX : this.scrollLeft) / w
    }
    /** Line the text block of the current page up with the screen again. */
    alignText() {
        if (!this.#page || !this.#box) return
        const top = this.scrollTop
        this.#place()
        this.scrollTop = top
    }
    #place(atEnd) {
        const w = this.#page.offsetWidth, screen = this.clientWidth, box = this.#box
        let x = this.#keepX * w
        if (this.fitText && box) {
            const block = (box.right - box.left) * w
            x = box.left * w - Math.max(screen * 0.015, (screen - block) / 2)
        }
        this.#jumped = false
        this.scrollTo({ left: x, top: 0, behavior: 'instant' })
        this.#openX = this.scrollLeft
        if (atEnd) this.scrollTo({ behavior: 'instant', top: this.scrollHeight,
            left: this.#rightX - this.scrollLeft > screen * 0.35 ? this.#rightX : this.#openX })
    }
    // scroll position with the right edge of the text (or page) at the right of the screen
    get #rightX() {
        const max = this.scrollWidth - this.clientWidth
        if (!this.#box) return max
        return Math.min(max, this.#box.right * this.#page.offsetWidth - this.clientWidth * 0.985)
    }
    /**
     * Continue reading by one screen: down the page, then over to the next column.
     * Returns false at the end (or start) of the page.
     */
    screenStep(dir) {
        const h = this.clientHeight, w = this.clientWidth
        const maxY = this.scrollHeight - h
        const go = (left, top) => { this.scrollTo({ left, top, behavior: 'instant' }); return true }
        if (dir > 0) {
            if (this.scrollTop < maxY - 4) return go(this.scrollLeft, this.scrollTop + h * 0.9)
            if (this.#rightX - this.scrollLeft > w * 0.35) {
                if (!this.#jumped) this.#openX = this.scrollLeft // the next page starts here again
                this.#jumped = true
                return go(Math.min(this.#rightX, this.scrollLeft + w * 0.95), 0)
            }
        } else {
            if (this.scrollTop > 4) return go(this.scrollLeft, this.scrollTop - h * 0.9)
            const back = this.scrollLeft - (this.#openX ?? 0)
            if (back > w * 0.35) return go(Math.max(this.#openX ?? 0, this.scrollLeft - w * 0.95), maxY)
        }
        return false
    }

    open(book) {
        this.book = book
        this.#makeSpreads()
    }
    #makeSpreads() {
        const { book } = this
        const { rendition } = book
        this.spread = rendition?.spread
        this.defaultViewport = rendition?.viewport

        const rtl = book.dir === 'rtl'
        const ltr = !rtl
        this.rtl = rtl

        if (rendition?.spread === 'none' || this.#factor)
            this.#spreads = book.sections.map(section => ({ center: section }))
        else this.#spreads = book.sections.reduce((arr, section, i) => {
            const last = arr[arr.length - 1]
            const { pageSpread } = section
            const newSpread = () => {
                const spread = {}
                arr.push(spread)
                return spread
            }
            if (pageSpread === 'center') {
                const spread = last.left || last.right ? newSpread() : last
                spread.center = section
            }
            else if (pageSpread === 'left') {
                const spread = last.center || last.left || ltr && i ? newSpread() : last
                spread.left = section
            }
            else if (pageSpread === 'right') {
                const spread = last.center || last.right || rtl && i ? newSpread() : last
                spread.right = section
            }
            else if (ltr) {
                if (last.center || last.right) newSpread().left = section
                else if (last.left || !i) last.right = section
                else last.left = section
            }
            else {
                if (last.center || last.left) newSpread().right = section
                else if (last.right || !i) last.left = section
                else last.right = section
            }
            return arr
        }, [{}])
    }
    get index() {
        const spread = this.#spreads[this.#index]
        const section = spread?.center ?? (this.#side === 'left'
            ? spread.left ?? spread.right : spread.right ?? spread.left)
        return this.book.sections.indexOf(section)
    }
    #reportLocation(reason) {
        this.dispatchEvent(new CustomEvent('relocate', { detail:
            { reason, range: null, index: this.index, fraction: 0, size: 1 } }))
    }
    getSpreadOf(section) {
        const spreads = this.#spreads
        for (let index = 0; index < spreads.length; index++) {
            const { left, right, center } = spreads[index]
            if (left === section) return { index, side: 'left' }
            if (right === section) return { index, side: 'right' }
            if (center === section) return { index, side: 'center' }
        }
    }
    async goToSpread(index, side, reason) {
        const atEnd = this.openAtEnd
        this.openAtEnd = false
        if (index < 0 || index > this.#spreads.length - 1) return
        if (index === this.#index) {
            this.#render(side)
            return
        }
        this.#index = index
        const spread = this.#spreads[index]
        if (spread.center) {
            const index = this.book.sections.indexOf(spread.center)
            const src = await spread.center?.load?.()
            await this.#showSpread({ center: { index, src }, atEnd })
        } else {
            const indexL = this.book.sections.indexOf(spread.left)
            const indexR = this.book.sections.indexOf(spread.right)
            const srcL = await spread.left?.load?.()
            const srcR = await spread.right?.load?.()
            const left = { index: indexL, src: srcL }
            const right = { index: indexR, src: srcR }
            await this.#showSpread({ left, right, side })
        }
        this.#reportLocation(reason)
    }
    async select(target) {
        await this.goTo(target)
        // TODO
    }
    async goTo(target) {
        const { book } = this
        const resolved = await target
        const section = book.sections[resolved.index]
        if (!section) return
        const { index, side } = this.getSpreadOf(section)
        await this.goToSpread(index, side)
    }
    async next() {
        const s = this.rtl ? this.#goLeft() : this.#goRight()
        if (!s) return this.goToSpread(this.#index + 1, this.rtl ? 'right' : 'left', 'page')
    }
    async prev() {
        const s = this.rtl ? this.#goRight() : this.#goLeft()
        if (!s) return this.goToSpread(this.#index - 1, this.rtl ? 'left' : 'right', 'page')
    }
    getContents() {
        return Array.from(this.#root.querySelectorAll('iframe'), frame => ({
            doc: frame.contentDocument,
            // TODO: index, overlayer
        }))
    }
    destroy() {
        this.#observer.unobserve(this)
    }
}

customElements.define('foliate-fxl', FixedLayout)
