/**
 * Incremental color collector, serialized by chrome.scripting.executeScript.
 * Keep it self-contained, in the isolated world, and read-only: it never
 * requests a resource, touches page DOM, or returns text, selectors or rules.
 *
 * It attaches to the active quick observation (same generation and OFF,
 * pagehide and expiry cleanup). The first call starts collection and each
 * call renews a short lease; without a reading view all state is released.
 */
export function colorCollector(
  expectedOrigin: string,
  expectedGeneration: string,
  known?: { collector: string; revision: number },
) {
  type Value = { property: string; value: string; count: number };
  type Use = {
    name: string;
    value: string;
    property: string;
    computed: string;
  };
  type Task = { node: Node; inert: boolean; self?: boolean };
  type Collector = {
    id: string;
    href: string;
    generation: string;
    revision: number;
    scanning: boolean;
    limited: boolean;
    elements: number;
    workMs: number;
    values: Map<string, Value>;
    variables: Map<string, { name: string; value: string }>;
    uses: Map<string, Use>;
    renew: () => void;
    stop: () => void;
  };
  const scope = globalThis as typeof globalThis & {
    __frillensQuickObservationV1?: {
      generation: string;
      cleanups?: Set<() => void>;
    };
    __frillensColorsV1?: Collector;
  };
  if (location.origin !== expectedOrigin) return null;
  const observation = scope.__frillensQuickObservationV1;
  if (!observation?.cleanups || observation.generation !== expectedGeneration) {
    scope.__frillensColorsV1?.stop();
    return null;
  }
  const { cleanups } = observation;

  let current = scope.__frillensColorsV1;
  // A same-document (SPA) navigation starts a new palette for the new route.
  if (
    current &&
    (current.href !== location.href ||
      current.generation !== expectedGeneration)
  ) {
    current.stop();
    current = undefined;
  }
  if (!current) current = start();
  else current.renew();

  const unchanged =
    known?.collector === current.id && known.revision === current.revision;
  return {
    origin: location.origin,
    href: location.href,
    generation: current.generation,
    collector: current.id,
    revision: current.revision,
    scanning: current.scanning,
    limited: current.limited,
    elements: current.elements,
    workMs: Math.round(current.workMs),
    ...(unchanged
      ? {}
      : {
          observations: [...current.values.values()].map(
            ({ property, value, count }) => ({ property, value, count }),
          ),
          variables: [...current.variables.values()],
          uses: [...current.uses.values()],
        }),
  };

  function start(): Collector {
    const limits = {
      elements: 20_000,
      values: 4096,
      valueChars: 4096,
      totalChars: 524_288,
      variables: 512,
      uses: 512,
      rules: 6000,
      roots: 256,
      pending: 2000,
      sliceMs: 8,
      pauseMs: 24,
      debounceMs: 250,
      fullIntervalMs: 2000,
      variableIntervalMs: 5000,
      leaseMs: 15_000,
    };
    const sides = ["top", "right", "bottom", "left"];
    const shapes = new Set([
      "path",
      "rect",
      "circle",
      "ellipse",
      "line",
      "polyline",
      "polygon",
      "text",
      "tspan",
      "textPath",
    ]);
    // Their children render only through a reference, never in place.
    const definitions = new Set([
      "defs",
      "symbol",
      "clipPath",
      "mask",
      "marker",
      "pattern",
      "linearGradient",
      "radialGradient",
      "filter",
    ]);
    const controls = new Set(["input", "textarea", "select", "button"]);
    const noPseudo = new Set([
      "img",
      "input",
      "textarea",
      "select",
      "video",
      "audio",
      "canvas",
      "iframe",
      "object",
      "embed",
      "br",
      "hr",
    ]);

    const records = new Map<Element, { doc: Document; values: Value[] }>();
    const roots = new Map<Node, Document>();
    const pending = new Map<Node, boolean>();
    const walkers = new WeakMap<Document, TreeWalker>();
    let chars = 0;
    let stopped = false;
    let fullDue = true;
    let sweepDue = false;
    let variablesDue = true;
    let lastFull = Number.NEGATIVE_INFINITY;
    let lastVariables = Number.NEGATIVE_INFINITY;
    let lastRunMs = 0;
    let changed = false;
    let sheets: string | undefined;
    let run: Generator<void> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lease: ReturnType<typeof setTimeout> | undefined;

    const collector: Collector = {
      id: crypto.randomUUID(),
      href: location.href,
      generation: expectedGeneration,
      revision: 0,
      scanning: true,
      limited: false,
      elements: 0,
      workMs: 0,
      values: new Map(),
      variables: new Map(),
      uses: new Map(),
      renew,
      stop,
    };

    function tag(node: Node): string {
      // Form controls can shadow element properties on their form.
      const name = (node as Element).localName as unknown;
      return typeof name === "string" ? name : "form";
    }

    /** TreeWalker navigation cannot be shadowed by named form controls. */
    function children(node: Node, doc: Document) {
      const elements: Element[] = [];
      let text = false;
      let walker = walkers.get(doc);
      if (!walker) {
        walker = doc.createTreeWalker(doc, 1 | 4);
        walkers.set(doc, walker);
      }
      walker.currentNode = node;
      for (let child = walker.firstChild(); child; child = walker.nextSibling())
        if (child.nodeType === 1) elements.push(child as Element);
        else if (!text) text = /\S/.test((child as Text).data);
      return { elements, text };
    }

    function shadow(node: Node): ShadowRoot | null {
      const root = (node as Element).shadowRoot;
      return root?.nodeType === 11 ? root : null;
    }

    function frameDocument(node: Node): Document | null {
      try {
        const doc = (node as HTMLIFrameElement).contentDocument;
        return doc?.documentElement && doc.defaultView ? doc : null;
      } catch {
        return null;
      }
    }

    function intern(property: string, raw: string): Value | undefined {
      // Source URLs are asset data and never part of a color observation.
      const value = raw.includes("url(")
        ? raw.replace(/url\((?:"(?:[^"\\]|\\.)*"|[^)"]*)\)/g, "none")
        : raw;
      const key = `${property}\0${value}`;
      const existing = collector.values.get(key);
      if (existing) return existing;
      if (
        value.length > limits.valueChars ||
        collector.values.size >= limits.values ||
        chars + value.length > limits.totalChars
      ) {
        collector.limited = true;
        return;
      }
      const created = { property, value, count: 0 };
      collector.values.set(key, created);
      chars += value.length;
      return created;
    }

    function release(values: readonly Value[]) {
      for (const item of values) {
        if (--item.count > 0) continue;
        if (collector.values.delete(`${item.property}\0${item.value}`))
          chars -= item.value.length;
      }
    }

    /** Replace one element's observations; repeated reads never add up. */
    function record(node: Element, doc: Document, values: Value[]) {
      const previous = records.get(node);
      if (!previous && !values.length) return;
      if (!previous && records.size >= limits.elements) {
        collector.limited = true;
        for (const item of values)
          if (item.count === 0) release([{ ...item, count: 1 }]);
        return;
      }
      for (const item of values) item.count++;
      if (previous) release(previous.values);
      if (values.length) records.set(node, { doc, values });
      else records.delete(node);
      if (
        previous?.values.length !== values.length ||
        values.some((item, index) => item !== previous?.values[index])
      )
        changed = true;
    }

    function boxColors(style: CSSStyleDeclaration, text: boolean) {
      const values: Value[] = [];
      const add = (property: string, value: string) => {
        if (!value || value === "none" || value === "rgba(0, 0, 0, 0)") return;
        const item = intern(property, value);
        if (item) values.push(item);
      };
      const read = (name: string) => style.getPropertyValue(name);
      // color and text-shadow inherit, so only boxes with text observe them.
      if (text) {
        add("color", read("color"));
        add("text-shadow", read("text-shadow"));
      }
      const decoration = read("text-decoration-line");
      if (decoration && decoration !== "none")
        add("text-decoration-color", read("text-decoration-color"));
      add("background-color", read("background-color"));
      const image = read("background-image");
      if (image.includes("gradient(")) add("background-image", image);
      add("box-shadow", read("box-shadow"));
      const borders = sides.flatMap((side) =>
        Number.parseFloat(read(`border-${side}-width`)) > 0 &&
        !["", "none", "hidden"].includes(read(`border-${side}-style`))
          ? [{ side, color: read(`border-${side}-color`) }]
          : [],
      );
      // A uniform border is one observation, not one for each side.
      if (
        borders.length > 1 &&
        borders.every(({ color }) => color === borders[0]?.color)
      )
        add("border-color", borders[0]?.color ?? "");
      else
        for (const { side, color } of borders)
          add(`border-${side}-color`, color);
      const outline = read("outline-style");
      if (
        outline &&
        outline !== "none" &&
        Number.parseFloat(read("outline-width")) > 0
      )
        add("outline-color", read("outline-color"));
      return values;
    }

    function gradientStops(node: Element, id: string): string[] {
      const root = node.getRootNode() as Document | ShadowRoot;
      let source = root.getElementById?.(id) ?? null;
      const stops: string[] = [];
      for (let hop = 0; source && hop < 4 && !stops.length; hop++) {
        if (!/^(?:linear|radial)Gradient$/.test(tag(source))) break;
        for (const stop of Array.from(source.children).slice(0, 64)) {
          const style = stop.ownerDocument.defaultView?.getComputedStyle(stop);
          if (
            tag(stop) === "stop" &&
            style &&
            style.getPropertyValue("stop-opacity") !== "0"
          )
            stops.push(style.getPropertyValue("stop-color"));
        }
        const href =
          source.getAttribute("href") ?? source.getAttribute("xlink:href");
        source = href?.startsWith("#")
          ? (root.getElementById?.(href.slice(1)) ?? null)
          : null;
      }
      return stops;
    }

    function svgColors(
      node: Element,
      name: string,
      style: CSSStyleDeclaration,
    ) {
      const values: Value[] = [];
      for (const property of ["fill", "stroke"]) {
        if (property === "fill" && name === "line") continue;
        const paint = style.getPropertyValue(property);
        if (
          !paint ||
          paint === "none" ||
          style.getPropertyValue(`${property}-opacity`) === "0" ||
          (property === "stroke" &&
            Number.parseFloat(style.getPropertyValue("stroke-width")) === 0)
        )
          continue;
        const reference = /^url\("?#([^"\\)]+)"?\)\s*(.*)$/.exec(paint);
        const stops = reference ? gradientStops(node, reference[1] ?? "") : [];
        const colors = stops.length
          ? stops
          : [reference ? reference[2] : paint];
        // One paint server is one observation of each distinct stop color.
        for (const color of new Set(colors)) {
          const item =
            color && color !== "none" ? intern(property, color) : undefined;
          if (item) values.push(item);
        }
      }
      return values;
    }

    function watch(root: Node, doc: Document): boolean {
      if (roots.has(root)) return true;
      if (roots.size >= limits.roots) {
        collector.limited = true;
        return false;
      }
      roots.set(root, doc);
      observer.observe(root, {
        subtree: true,
        childList: true,
        attributes: true,
        characterData: true,
      });
      root.addEventListener("transitionend", settled, true);
      root.addEventListener("animationend", settled, true);
      root.addEventListener("load", loaded, true);
      return true;
    }

    function unwatch(root: Node) {
      roots.delete(root);
      root.removeEventListener("transitionend", settled, true);
      root.removeEventListener("animationend", settled, true);
      root.removeEventListener("load", loaded, true);
    }

    /** Drop observations of a subtree that stopped rendering. */
    function* forget(start: Node): Generator<void> {
      const stack: Node[] = [start];
      for (let node = stack.pop(); node; node = stack.pop()) {
        const doc = node.ownerDocument ?? document;
        const previous = records.get(node as Element);
        if (previous) record(node as Element, previous.doc, []);
        stack.push(...children(node, doc).elements);
        const root = node.nodeType === 1 ? shadow(node) : null;
        if (root) stack.push(root);
        const frame = tag(node) === "iframe" ? frameDocument(node) : null;
        if (frame?.documentElement) stack.push(frame.documentElement);
        yield;
      }
    }

    function* visit(task: Task, stack: Task[]): Generator<void> {
      const { node, inert } = task;
      const doc = node.ownerDocument;
      if (!doc?.defaultView || !node.isConnected) return;
      if (node.nodeType !== 1) {
        // Shadow roots have no box of their own.
        for (const element of children(node, doc).elements.reverse())
          stack.push({ node: element, inert });
        return;
      }
      const element = node as Element;
      const view = doc.defaultView;
      const name = tag(element);
      const style = view.getComputedStyle(element);
      const display = style.getPropertyValue("display");
      // Elements outside the flat tree have no computed display.
      if (!display || display === "none") {
        yield* forget(element);
        return;
      }
      const { elements, text } = children(element, doc);
      const svg = element.namespaceURI === "http://www.w3.org/2000/svg";
      const inactive = inert || (svg && definitions.has(name));
      const visible = style.getPropertyValue("visibility") === "visible";
      let values: Value[] = [];
      if (!inactive && visible) {
        if (svg && shapes.has(name)) values = svgColors(element, name, style);
        else if (!svg || (name === "svg" && !isNestedSvg(element))) {
          if (display === "contents") {
            const item = text
              ? intern("color", style.getPropertyValue("color"))
              : undefined;
            if (item) values.push(item);
          } else {
            values = boxColors(style, !svg && (text || controls.has(name)));
          }
        }
      }
      if (!inactive && !svg && !noPseudo.has(name)) {
        for (const pseudo of ["::before", "::after"]) {
          const generated = view.getComputedStyle(element, pseudo);
          const content = generated.getPropertyValue("content");
          if (
            !content ||
            content === "none" ||
            content === "normal" ||
            generated.getPropertyValue("display") === "none" ||
            generated.getPropertyValue("visibility") !== "visible"
          )
            continue;
          values.push(
            ...boxColors(
              generated,
              /"(?:[^"\\]|\\.)+"|counters?\(/.test(content),
            ),
          );
        }
      }
      record(element, doc, values);

      if (task.self) return;
      const root = shadow(element);
      if (style.getPropertyValue("content-visibility") === "hidden") {
        for (const child of elements) yield* forget(child);
        if (root) yield* forget(root);
        return;
      }
      const closed =
        name === "details" && !(element as HTMLDetailsElement).open;
      const summary = closed
        ? elements.find((child) => tag(child) === "summary")
        : undefined;
      for (const child of elements.reverse())
        if (closed && child !== summary) yield* forget(child);
        else stack.push({ node: child, inert: inactive });
      if (root && watch(root, doc)) stack.push({ node: root, inert: inactive });
      // An accessible contentDocument is same-origin by definition.
      const frame = name === "iframe" ? frameDocument(element) : null;
      if (frame?.documentElement && watch(frame, frame))
        stack.push({ node: frame.documentElement, inert: false });
    }

    function isNestedSvg(element: Element): boolean {
      return Boolean((element as SVGElement).ownerSVGElement);
    }

    /** Whether the ancestors of a changed node render it. */
    function isRendered(node: Node): boolean {
      let child = node;
      for (let depth = 0; depth < 512; depth++) {
        const slot = (child as Element).assignedSlot;
        const parent: Node | null =
          (slot?.nodeType === 1 ? slot : null) ?? child.parentNode;
        if (!parent) return false;
        if (parent.nodeType === 9) {
          const frame = (parent as Document).defaultView?.frameElement;
          if (!frame) return parent === document;
          child = frame;
          continue;
        }
        if (parent.nodeType === 11) {
          const host = (parent as ShadowRoot).host;
          if (!host) return false;
          child = host;
        } else {
          if (
            tag(parent) === "details" &&
            !(parent as HTMLDetailsElement).open &&
            tag(child) !== "summary"
          )
            return false;
          child = parent;
        }
        const style = child.ownerDocument?.defaultView?.getComputedStyle(
          child as Element,
        );
        const display = style?.getPropertyValue("display");
        if (
          !display ||
          display === "none" ||
          style?.getPropertyValue("content-visibility") === "hidden"
        )
          return false;
      }
      return false;
    }

    function* sweep(): Generator<void> {
      const live = new Set<Document>([document]);
      for (const [root, doc] of roots) {
        if (root.nodeType === 11) {
          if (!root.isConnected) unwatch(root);
          continue;
        }
        const frame = doc.defaultView?.frameElement;
        if (
          doc === document ||
          (frame?.isConnected && frameDocument(frame) === doc)
        )
          live.add(doc);
        else unwatch(root);
      }
      let checked = 0;
      for (const [element, { doc }] of records) {
        if (!element.isConnected || !live.has(doc)) record(element, doc, []);
        if (++checked % 64 === 0) yield;
      }
    }

    function supported(value: string): boolean {
      return (
        value.length > 0 &&
        value.length <= 128 &&
        !/^(?:inherit|initial|unset|revert|revert-layer)$/i.test(value) &&
        typeof CSS !== "undefined" &&
        CSS.supports("color", value)
      );
    }

    /**
     * Declared variables come from computed root styles. A use is reported
     * only for a rendered element matched by a readable rule with var().
     */
    function* readVariables(): Generator<void> {
      const variables: Collector["variables"] = new Map();
      const uses: Collector["uses"] = new Map();
      const names = /var\(\s*(--[\w-]{1,126})/g;
      const properties = [
        "color",
        "background",
        "background-color",
        "background-image",
        "border",
        "border-color",
        ...sides.flatMap((side) => [`border-${side}`, `border-${side}-color`]),
        "outline",
        "outline-color",
        "text-decoration",
        "text-decoration-color",
        "text-shadow",
        "box-shadow",
        "fill",
        "stroke",
      ];
      const longhand = (property: string) =>
        property === "border" || property === "border-color"
          ? "border-top-color"
          : property === "background"
            ? "background-color"
            : /^(?:outline|text-decoration|border-\w+)$/.test(property)
              ? `${property}-color`
              : property;
      let rules = 0;

      const use = (element: Element, declared: CSSStyleDeclaration) => {
        const style =
          element.ownerDocument.defaultView?.getComputedStyle(element);
        const display = style?.getPropertyValue("display");
        if (!style || !display || display === "none" || !isRendered(element))
          return;
        for (const property of properties) {
          const text = declared.getPropertyValue(property);
          if (!text.includes("var(")) continue;
          const target = longhand(property);
          const computed = [
            style.getPropertyValue(target),
            ...(property === "background"
              ? [style.getPropertyValue("background-image")]
              : []),
          ].find(
            (value) =>
              value && value !== "none" && value !== "rgba(0, 0, 0, 0)",
          );
          if (!computed || computed.length > limits.valueChars) continue;
          for (const [, name] of text.slice(0, 2048).matchAll(names)) {
            const value = name ? style.getPropertyValue(name).trim() : "";
            if (!name || !supported(value)) continue;
            const safe = computed.replace(
              /url\((?:"(?:[^"\\]|\\.)*"|[^)"]*)\)/g,
              "none",
            );
            const key = `${name}\0${value}\0${safe}`;
            if (uses.has(key)) continue;
            if (uses.size >= limits.uses) {
              collector.limited = true;
              return;
            }
            uses.set(key, { name, value, property: target, computed: safe });
          }
        }
      };

      function* visitRules(
        list: CSSRuleList,
        root: Document | ShadowRoot,
        view: Window & typeof globalThis,
        depth: number,
      ): Generator<void> {
        for (let index = 0; index < list.length; index++) {
          if (++rules > limits.rules) {
            collector.limited = true;
            return;
          }
          if (rules % 16 === 0) yield;
          const rule = list[index] as
            | (CSSRule & {
                selectorText?: string;
                style?: CSSStyleDeclaration;
                cssRules?: CSSRuleList;
                conditionText?: string;
                media?: MediaList;
                nameText?: string;
              })
            | undefined;
          if (!rule) continue;
          if (rule.selectorText !== undefined && rule.style) {
            if (!rule.style.cssText.includes("var(")) continue;
            yield;
            let checked = 0;
            try {
              for (const element of root.querySelectorAll(rule.selectorText)) {
                use(element, rule.style);
                if (++checked >= 4) break;
              }
            } catch {}
          } else if (rule.cssRules && depth < 6) {
            // Only enter groups whose condition is known to hold.
            const applies =
              rule.type === 4
                ? view.matchMedia(rule.media?.mediaText ?? "not all").matches
                : rule.type === 12
                  ? view.CSS.supports(rule.conditionText ?? "")
                  : rule.constructor.name === "CSSLayerBlockRule";
            if (applies)
              yield* visitRules(rule.cssRules, root, view, depth + 1);
          }
        }
      }

      for (const [root, doc] of [...roots]) {
        const view = doc.defaultView as (Window & typeof globalThis) | null;
        if (!view || rules > limits.rules) continue;
        const hosts =
          root.nodeType === 11
            ? [(root as ShadowRoot).host]
            : [doc.documentElement, doc.body];
        for (const host of hosts) {
          if (!host || typeof host.computedStyleMap !== "function") continue;
          const style = view.getComputedStyle(host);
          let seen = 0;
          for (const [name] of host.computedStyleMap()) {
            if (++seen % 64 === 0) yield;
            if (!/^--[\w-]{1,126}$/.test(name)) continue;
            const value = style.getPropertyValue(name).trim();
            const key = `${name}\0${value}`;
            if (variables.has(key) || !supported(value)) continue;
            if (variables.size >= limits.variables) {
              collector.limited = true;
              break;
            }
            variables.set(key, { name, value });
          }
        }
        const scopeRoot = root as Document | ShadowRoot;
        const readable = [
          ...Array.from(scopeRoot.styleSheets),
          ...(scopeRoot.adoptedStyleSheets ?? []),
        ].slice(0, 64);
        for (const sheet of readable) {
          try {
            if (
              sheet.disabled ||
              (sheet.media.mediaText &&
                !view.matchMedia(sheet.media.mediaText).matches)
            )
              continue;
            yield* visitRules(sheet.cssRules, scopeRoot, view, 0);
          } catch {
            // Cross-origin stylesheets stay unreadable.
          }
        }
        let inline = 0;
        for (const element of scopeRoot.querySelectorAll('[style*="var(--"]')) {
          use(element, (element as HTMLElement).style);
          if (++inline >= 256) break;
          if (inline % 16 === 0) yield;
        }
      }
      const same = <T>(a: Map<string, T>, b: Map<string, T>) =>
        a.size === b.size && [...a.keys()].every((key) => b.has(key));
      if (!same(collector.variables, variables) || !same(collector.uses, uses))
        changed = true;
      collector.variables = variables;
      collector.uses = uses;
    }

    function* work(): Generator<void> {
      const now = performance.now();
      const full = fullDue && now - lastFull >= limits.fullIntervalMs;
      const stack: Task[] = [];
      let visited = 0;
      const seen = new Set<Node>();
      if (full) {
        fullDue = false;
        sweepDue = true;
        pending.clear();
        collector.limited = false;
        watch(document, document);
        if (document.documentElement)
          stack.push({ node: document.documentElement, inert: false });
      } else {
        const batch = [...pending];
        pending.clear();
        for (const [node, self] of batch) {
          yield;
          if (!node.isConnected) continue;
          if (isRendered(node)) stack.push({ node, inert: false, self });
          else yield* forget(node);
        }
      }
      if (sweepDue) {
        sweepDue = false;
        yield* sweep();
      }
      for (let task = stack.pop(); task; task = stack.pop()) {
        yield;
        // A subtree visit supersedes an earlier self-only visit.
        if (seen.has(task.node)) continue;
        if (!task.self) seen.add(task.node);
        if (++visited > limits.elements) {
          collector.limited = true;
          break;
        }
        try {
          yield* visit(task, stack);
        } catch {
          // A hostile or disappearing node must not stop the scan.
        }
      }
      if (full) {
        lastFull = performance.now();
        sheets = stylesheetState();
        collector.elements = visited;
      }
      if (changed || full) variablesDue = true;
      if (
        variablesDue &&
        (full || performance.now() - lastVariables >= limits.variableIntervalMs)
      ) {
        variablesDue = false;
        yield* readVariables();
        lastVariables = performance.now();
      }
    }

    function step() {
      timer = undefined;
      if (stopped) return;
      const began = performance.now();
      if (!run) {
        lastRunMs = 0;
        run = work();
      }
      let done = false;
      try {
        while (!done && performance.now() - began < limits.sliceMs)
          done = run.next().done === true;
      } catch {
        done = true;
      }
      const spent = performance.now() - began;
      lastRunMs += spent;
      collector.workMs += spent;
      if (changed) {
        changed = false;
        collector.revision++;
      }
      if (!done) {
        timer = setTimeout(step, limits.pauseMs);
        return;
      }
      run = undefined;
      collector.scanning = false;
      schedule();
    }

    /** Coalesce mutations and keep collection below about a tenth of CPU. */
    function schedule() {
      if (stopped || timer !== undefined || run) return;
      const now = performance.now();
      const idle = Math.max(limits.debounceMs, lastRunMs * 10);
      let delay: number | undefined;
      if (pending.size || sweepDue) delay = idle;
      else if (fullDue)
        delay = Math.max(idle, lastFull + limits.fullIntervalMs - now);
      else if (variablesDue)
        delay = Math.max(idle, lastVariables + limits.variableIntervalMs - now);
      if (delay !== undefined) timer = setTimeout(step, delay);
    }

    function enqueue(node: Node, self: boolean) {
      if (fullDue) return;
      // Re-read a whole SVG: fills may depend on its gradients and symbols.
      let target = node;
      for (let depth = 0; depth < 16; depth++) {
        const owner = (target as SVGElement).ownerSVGElement;
        if (owner?.nodeType !== 1) break;
        target = owner;
      }
      const subtree = !self || target !== node;
      if (pending.size >= limits.pending) {
        pending.clear();
        fullDue = true;
      } else
        pending.set(target, pending.get(target) === false ? false : !subtree);
    }

    function isStylesheet(node: Node): boolean {
      if (node.nodeType === 3)
        return node.parentNode ? isStylesheet(node.parentNode) : false;
      if (node.nodeType !== 1) return false;
      const name = tag(node);
      return (
        name === "style" ||
        (name === "link" &&
          /stylesheet/i.test((node as HTMLLinkElement).rel ?? ""))
      );
    }

    const observer = new MutationObserver((mutations) => {
      if (stopped) return;
      for (const mutation of mutations) {
        const { target } = mutation;
        if (
          isStylesheet(target) ||
          [...mutation.addedNodes, ...mutation.removedNodes].some(isStylesheet)
        ) {
          fullDue = true;
          continue;
        }
        if (mutation.type === "childList") {
          if (mutation.removedNodes.length) sweepDue = true;
          // Direct text may have appeared or disappeared with its children.
          enqueue(target, true);
          for (const node of mutation.addedNodes)
            if (node.nodeType === 1) enqueue(node, false);
        } else if (mutation.type === "characterData") {
          if (target.parentNode?.nodeType === 1)
            enqueue(target.parentNode, true);
        } else if (
          target === target.ownerDocument?.documentElement ||
          target === target.ownerDocument?.body
        ) {
          // Theme switches usually change the root class or data attribute.
          fullDue = true;
        } else enqueue(target, false);
      }
      schedule();
    });

    function settled(event: Event) {
      const target = event.target as Node | null;
      const property = (event as TransitionEvent).propertyName;
      if (
        target?.nodeType === 1 &&
        (property === undefined ||
          /color|background|shadow|fill|stroke|^--/.test(property))
      ) {
        enqueue(target, false);
        schedule();
      }
    }

    function loaded(event: Event) {
      const target = event.target as Node | null;
      if (target?.nodeType !== 1) return;
      if (isStylesheet(target)) fullDue = true;
      else if (tag(target) === "iframe") {
        sweepDue = true;
        enqueue(target, false);
      } else return;
      schedule();
    }

    function themeChanged() {
      fullDue = true;
      schedule();
    }

    /** Script-inserted rules and toggled sheets cause no DOM mutation. */
    function stylesheetState(): string {
      let state = "";
      for (const root of roots.keys()) {
        const { styleSheets, adoptedStyleSheets } = root as Document;
        for (const sheet of [
          ...Array.from(styleSheets).slice(0, 64),
          ...(adoptedStyleSheets ?? []).slice(0, 64),
        ]) {
          let size = -1;
          try {
            size = sheet.cssRules.length;
          } catch {
            // Cross-origin stylesheets stay unreadable.
          }
          state += `${size}${sheet.disabled ? "!" : ""},`;
        }
        state += ";";
      }
      return state;
    }

    function renew() {
      // Compare only with the state read by a completed full pass.
      const state = sheets === undefined ? undefined : stylesheetState();
      if (state !== sheets) {
        sheets = state;
        fullDue = true;
        schedule();
      }
      clearTimeout(lease);
      lease = setTimeout(stop, limits.leaseMs);
    }

    const theme = window.matchMedia?.("(prefers-color-scheme: dark)");

    function stop() {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      clearTimeout(lease);
      observer.disconnect();
      theme?.removeEventListener("change", themeChanged);
      for (const root of [...roots.keys()]) unwatch(root);
      records.clear();
      pending.clear();
      collector.values.clear();
      collector.variables.clear();
      collector.uses.clear();
      run = undefined;
      cleanups.delete(stop);
      if (scope.__frillensColorsV1 === collector)
        delete scope.__frillensColorsV1;
    }

    scope.__frillensColorsV1 = collector;
    cleanups.add(stop);
    theme?.addEventListener("change", themeChanged);
    renew();
    step();
    return collector;
  }
}
