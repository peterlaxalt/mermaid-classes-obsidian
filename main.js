const {
  MarkdownRenderer,
  Notice,
  Plugin,
  TextFileView,
} = require("obsidian");

const VIEW_TYPE_UMAMI_MERMAID = "umami-mermaid-view";
const EXPORT_STYLE_PROPS = [
  "fill",
  "fill-opacity",
  "stroke",
  "stroke-opacity",
  "stroke-width",
  "stroke-dasharray",
  "stroke-linecap",
  "stroke-linejoin",
  "opacity",
  "color",
  "background-color",
  "font-size",
  "font-weight",
  "font-style",
  "font-family",
  "text-anchor",
  "dominant-baseline",
  "letter-spacing",
  "word-spacing",
  "white-space",
  "visibility",
  "display",
  "filter",
];

function countMatches(value, pattern) {
  return (value.match(pattern) ?? []).length;
}

function parseClassIdFromDeclaration(line) {
  const match = line.match(/^\s*class\s+([A-Za-z0-9_.$-]+)/);
  return match?.[1] ?? null;
}

function parseConnectorEndpoints(line) {
  const trimmed = line.trim();
  if (
    !trimmed ||
    trimmed.startsWith("%%") ||
    trimmed.startsWith("class ") ||
    trimmed.startsWith("classDef ") ||
    trimmed.startsWith("namespace ")
  ) {
    return null;
  }

  const match = trimmed.match(
    /^([A-Za-z0-9_.$-]+)\s+([-.o*<>x|()]+(?:\s+[-.o*<>x|()]+)?)\s+([A-Za-z0-9_.$-]+)(?:\s*:.*)?$/
  );
  if (!match) {
    return null;
  }

  return {
    from: match[1],
    to: match[3],
  };
}

function parseClassDiagramSource(source) {
  const lines = (source ?? "").split("\n");
  const diagramIndex = lines.findIndex((line) => line.trim() === "classDiagram");
  if (diagramIndex === -1) {
    return {
      isClassDiagram: false,
      source: source ?? "",
      namespaces: [],
    };
  }

  const headerLines = lines.slice(0, diagramIndex + 1);
  const bodyLines = lines.slice(diagramIndex + 1);
  const namespaces = [];
  const globalLines = [];
  let currentNamespace = null;
  let namespaceDepth = 0;

  for (const line of bodyLines) {
    if (!currentNamespace) {
      const namespaceMatch = line.match(/^\s*namespace\s+([A-Za-z0-9_.$-]+)\s*\{/);
      if (namespaceMatch) {
        currentNamespace = {
          name: namespaceMatch[1],
          lines: [line],
          classIds: new Set(),
        };
        const classId = parseClassIdFromDeclaration(line);
        if (classId) {
          currentNamespace.classIds.add(classId);
        }
        namespaceDepth = countMatches(line, /\{/g) - countMatches(line, /\}/g);
        if (namespaceDepth <= 0) {
          namespaces.push(currentNamespace);
          currentNamespace = null;
          namespaceDepth = 0;
        }
        continue;
      }

      globalLines.push(line);
      continue;
    }

    currentNamespace.lines.push(line);
    const classId = parseClassIdFromDeclaration(line);
    if (classId) {
      currentNamespace.classIds.add(classId);
    }

    namespaceDepth += countMatches(line, /\{/g) - countMatches(line, /\}/g);
    if (namespaceDepth <= 0) {
      namespaces.push(currentNamespace);
      currentNamespace = null;
      namespaceDepth = 0;
    }
  }

  if (currentNamespace) {
    namespaces.push(currentNamespace);
  }

  return {
    isClassDiagram: true,
    source: source ?? "",
    headerLines,
    globalLines,
    namespaces: namespaces.map((namespace) => ({
      name: namespace.name,
      lines: namespace.lines,
      classIds: Array.from(namespace.classIds),
    })),
  };
}

function buildFilteredClassDiagramSource(parsed, selectedNamespaces) {
  if (!parsed?.isClassDiagram) {
    return parsed?.source ?? "";
  }

  const visibleNamespaces = parsed.namespaces.filter((namespace) =>
    selectedNamespaces.has(namespace.name)
  );
  const visibleClassIds = new Set(
    visibleNamespaces.flatMap((namespace) => namespace.classIds)
  );

  const filteredGlobalLines = parsed.globalLines.filter((line) => {
    const endpoints = parseConnectorEndpoints(line);
    if (!endpoints) {
      return true;
    }

    return visibleClassIds.has(endpoints.from) && visibleClassIds.has(endpoints.to);
  });

  return [
    ...parsed.headerLines,
    ...visibleNamespaces.flatMap((namespace) => namespace.lines),
    ...filteredGlobalLines,
  ].join("\n");
}

class UmamiMermaidView extends TextFileView {
  constructor(leaf) {
    super(leaf);
    this.renderVersion = 0;
    this.zoom = 1;
    this.parsedDiagram = null;
    this.selectedNamespaces = new Set();
    this.namespaceSelectionInitialized = false;
  }

  getViewType() {
    return VIEW_TYPE_UMAMI_MERMAID;
  }

  getDisplayText() {
    return this.file?.basename ?? "mermaid";
  }

  getIcon() {
    return "git-branch";
  }

  async onOpen() {
    await super.onOpen();
    this.contentEl.empty();
    this.contentEl.addClass("umami-mermaid-view");
    this.actionsEl = this.contentEl.createDiv({ cls: "umami-mermaid-actions" });
    this.copyButton = this.actionsEl.createEl("button", {
      cls: "umami-mermaid-toolbar-button umami-mermaid-text-button",
      text: "copy",
    });
    this.copyButton.setAttribute("aria-label", "Copy mermaid source");
    this.copyButton.addEventListener("click", () => this.copySource());
    this.exportButton = this.actionsEl.createEl("button", {
      cls: "umami-mermaid-toolbar-button umami-mermaid-text-button",
      text: "export",
    });
    this.exportButton.setAttribute("aria-label", "Copy SVG to clipboard");
    this.exportButton.addEventListener("click", () => this.exportSvg());
    this.toolbarEl = this.contentEl.createDiv({ cls: "umami-mermaid-toolbar" });
    this.zoomOutButton = this.toolbarEl.createEl("button", {
      cls: "umami-mermaid-toolbar-button",
      text: "-",
    });
    this.zoomOutButton.setAttribute("aria-label", "Zoom out");
    this.zoomOutButton.addEventListener("click", () => this.updateZoom(-0.1));
    this.zoomResetButton = this.toolbarEl.createEl("button", {
      cls: "umami-mermaid-toolbar-button",
      text: "R",
    });
    this.zoomResetButton.setAttribute("aria-label", "Reset zoom");
    this.zoomResetButton.addEventListener("click", () => this.resetZoom());
    this.zoomInButton = this.toolbarEl.createEl("button", {
      cls: "umami-mermaid-toolbar-button",
      text: "+",
    });
    this.zoomInButton.setAttribute("aria-label", "Zoom in");
    this.zoomInButton.addEventListener("click", () => this.updateZoom(0.1));
    this.namespacePanelEl = this.contentEl.createDiv({
      cls: "umami-mermaid-namespace-panel",
    });
    this.previewEl = this.contentEl.createDiv({ cls: "umami-mermaid-preview" });
    this.resizeObserver = new ResizeObserver(() => this.applyZoom());
    this.resizeObserver.observe(this.previewEl);
    if (this.file) {
      await this.onLoadFile(this.file);
    } else {
      await this.renderDiagram();
    }
  }

  async onClose() {
    this.resizeObserver?.disconnect();
    this.contentEl.empty();
    await super.onClose();
  }

  getViewData() {
    return this.data ?? "";
  }

  async setViewData(data) {
    this.data = data ?? "";
    this.parsedDiagram = parseClassDiagramSource(this.data);
    this.reconcileNamespaceSelection();
    this.renderNamespacePanel();
    await this.renderDiagram();
  }

  async onLoadFile(file) {
    await super.onLoadFile(file);
    this.data = await this.app.vault.cachedRead(file);
    this.parsedDiagram = parseClassDiagramSource(this.data);
    this.selectedNamespaces = new Set(
      this.parsedDiagram.isClassDiagram
        ? this.parsedDiagram.namespaces.map((namespace) => namespace.name)
        : []
    );
    this.namespaceSelectionInitialized = this.parsedDiagram.isClassDiagram;
    this.renderNamespacePanel();
    await this.renderDiagram();
  }

  clear() {
    this.data = "";
    this.renderRootEl = null;
    this.diagramSvgEl = null;
    if (this.previewEl) {
      this.previewEl.empty();
    }
    if (this.namespacePanelEl) {
      this.namespacePanelEl.empty();
      this.namespacePanelEl.addClass("is-hidden");
    }
  }

  async copySource() {
    const source = this.getRenderedSource();
    await this.copySourceText(source);
  }

  async copySourceText(source) {
    if (!source.trim()) {
      new Notice("No mermaid source to copy.");
      return;
    }

    await navigator.clipboard.writeText(source);
    new Notice("Copied mermaid source.");
  }

  reconcileNamespaceSelection() {
    if (!this.parsedDiagram?.isClassDiagram) {
      this.selectedNamespaces = new Set();
      this.namespaceSelectionInitialized = false;
      return;
    }

    const availableNamespaces = new Set(
      this.parsedDiagram.namespaces.map((namespace) => namespace.name)
    );

    if (!this.namespaceSelectionInitialized) {
      this.selectedNamespaces = new Set(availableNamespaces);
      this.namespaceSelectionInitialized = true;
      return;
    }

    this.selectedNamespaces = new Set(
      Array.from(this.selectedNamespaces).filter((name) => availableNamespaces.has(name))
    );
  }

  getRenderedSource() {
    if (!this.parsedDiagram?.isClassDiagram) {
      return this.data ?? "";
    }

    return buildFilteredClassDiagramSource(this.parsedDiagram, this.selectedNamespaces);
  }

  getNamespaceSource(namespaceName) {
    if (!this.parsedDiagram?.isClassDiagram) {
      return this.data ?? "";
    }

    return buildFilteredClassDiagramSource(this.parsedDiagram, new Set([namespaceName]));
  }

  toggleNamespace(namespaceName, checked) {
    if (checked) {
      this.selectedNamespaces.add(namespaceName);
    } else {
      this.selectedNamespaces.delete(namespaceName);
    }

    this.renderNamespacePanel();
    this.renderDiagram();
  }

  selectAllNamespaces() {
    if (!this.parsedDiagram?.isClassDiagram) {
      return;
    }

    this.selectedNamespaces = new Set(
      this.parsedDiagram.namespaces.map((namespace) => namespace.name)
    );
    this.renderNamespacePanel();
    this.renderDiagram();
  }

  clearAllNamespaces() {
    this.selectedNamespaces = new Set();
    this.renderNamespacePanel();
    this.renderDiagram();
  }

  async copyNamespaceSource(namespaceName) {
    await this.copySourceText(this.getNamespaceSource(namespaceName));
  }

  async exportNamespaceSvg(namespaceName) {
    await this.copySvgMarkupToClipboard(this.getNamespaceSource(namespaceName));
  }

  renderNamespacePanel() {
    if (!this.namespacePanelEl) {
      return;
    }

    this.namespacePanelEl.empty();
    if (!this.parsedDiagram?.isClassDiagram || this.parsedDiagram.namespaces.length === 0) {
      this.namespacePanelEl.addClass("is-hidden");
      return;
    }

    this.namespacePanelEl.removeClass("is-hidden");

    const headerEl = this.namespacePanelEl.createDiv({
      cls: "umami-mermaid-namespace-panel-header",
    });
    headerEl.createSpan({ text: "namespaces" });

    const controlsEl = headerEl.createDiv({
      cls: "umami-mermaid-namespace-panel-controls",
    });
    const allButton = controlsEl.createEl("a", {
      cls: "umami-mermaid-namespace-panel-button",
      text: "all",
      href: "#",
    });
    allButton.addEventListener("click", (event) => {
      event.preventDefault();
      this.selectAllNamespaces();
    });

    const noneButton = controlsEl.createEl("a", {
      cls: "umami-mermaid-namespace-panel-button",
      text: "none",
      href: "#",
    });
    noneButton.addEventListener("click", (event) => {
      event.preventDefault();
      this.clearAllNamespaces();
    });

    const listEl = this.namespacePanelEl.createDiv({
      cls: "umami-mermaid-namespace-list",
    });

    for (const namespace of this.parsedDiagram.namespaces) {
      const rowEl = listEl.createEl("label", {
        cls: "umami-mermaid-namespace-row",
      });
      const checkboxEl = rowEl.createEl("input", { type: "checkbox" });
      checkboxEl.checked = this.selectedNamespaces.has(namespace.name);
      checkboxEl.addEventListener("change", () => {
        this.toggleNamespace(namespace.name, checkboxEl.checked);
      });

      rowEl.createSpan({
        cls: "umami-mermaid-namespace-label",
        text: namespace.name,
      });

      const actionsEl = rowEl.createSpan({
        cls: "umami-mermaid-namespace-row-actions",
      });

      const copyLink = actionsEl.createEl("a", {
        cls: "umami-mermaid-namespace-row-action",
        text: "copy",
        href: "#",
      });
      copyLink.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        this.copyNamespaceSource(namespace.name);
      });

      const exportLink = actionsEl.createEl("a", {
        cls: "umami-mermaid-namespace-row-action",
        text: "export",
        href: "#",
      });
      exportLink.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        this.exportNamespaceSvg(namespace.name);
      });
    }
  }

  updateZoom(delta) {
    const nextZoom = Math.max(0.2, Math.min(40, this.zoom + delta));
    this.zoom = Number(nextZoom.toFixed(2));
    this.applyZoom();
  }

  resetZoom() {
    this.zoom = 1;
    this.applyZoom();
  }

  applyZoom() {
    if (!this.renderRootEl || !this.previewEl) {
      return;
    }

    const baseWidth = this.previewEl.clientWidth || 1;
    const scaledWidth = Math.max(120, Math.round(baseWidth * this.zoom));
    this.renderRootEl.style.width = `${scaledWidth}px`;
  }

  async exportSvg() {
    const source = this.getRenderedSource();
    if (!source.trim()) {
      new Notice("No rendered diagram to export.");
      return;
    }

    try {
      await this.copySvgMarkupToClipboard(source);
    } catch (error) {
      new Notice(`SVG export failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async renderSourceToSvgMarkup(source) {
    const renderHost = document.createElement("div");
    renderHost.addClass("umami-mermaid-export-host");
    renderHost.style.position = "fixed";
    renderHost.style.left = "-100000px";
    renderHost.style.top = "0";
    renderHost.style.pointerEvents = "none";
    renderHost.style.opacity = "0";
    document.body.appendChild(renderHost);

    try {
      await MarkdownRenderer.render(
        this.app,
        `\`\`\`mermaid\n${source}\n\`\`\``,
        renderHost,
        this.file?.path ?? "",
        this
      );

      const svg = renderHost.querySelector("svg");
      if (!svg) {
        throw new Error("mermaid did not return an svg");
      }

      return this.createStandaloneSvgMarkup(svg);
    } finally {
      renderHost.remove();
    }
  }

  async copySvgMarkupToClipboard(source) {
    const svgMarkup = await this.renderSourceToSvgMarkup(source);
    await navigator.clipboard.writeText(svgMarkup);
    new Notice("Copied SVG to clipboard.");
  }

  async getAvailableExportPath(initialPath) {
    let candidate = initialPath;
    let counter = 2;
    while (this.app.vault.getAbstractFileByPath(candidate)) {
      candidate = initialPath.replace(/(\.[^./]+)$/i, `-${counter}$1`);
      counter += 1;
    }
    return candidate;
  }

  copyComputedStyles(sourceEl, targetEl) {
    const computedStyle = window.getComputedStyle(sourceEl);
    const styleText = EXPORT_STYLE_PROPS.map((property) => {
      let value = computedStyle.getPropertyValue(property);
      if (!value) {
        return "";
      }

      if (property === "font-family") {
        value = "system-ui, sans-serif";
      }

      return `${property}:${value};`;
    })
      .filter(Boolean)
      .join("");

    if (styleText) {
      targetEl.setAttribute("style", styleText);
    }

    const sourceChildren = Array.from(sourceEl.children);
    const targetChildren = Array.from(targetEl.children);
    for (let index = 0; index < sourceChildren.length; index += 1) {
      const sourceChild = sourceChildren[index];
      const targetChild = targetChildren[index];
      if (sourceChild instanceof Element && targetChild instanceof Element) {
        this.copyComputedStyles(sourceChild, targetChild);
      }
    }
  }

  replaceForeignObjects(svgRoot) {
    const foreignObjects = Array.from(svgRoot.querySelectorAll("foreignObject"));
    for (const foreignObject of foreignObjects) {
      const textContent = (foreignObject.textContent ?? "")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);

      const x = Number(foreignObject.getAttribute("x") ?? "0");
      const y = Number(foreignObject.getAttribute("y") ?? "0");
      const width = Number(foreignObject.getAttribute("width") ?? "0");
      const height = Number(foreignObject.getAttribute("height") ?? "0");

      const textEl = document.createElementNS("http://www.w3.org/2000/svg", "text");
      textEl.setAttribute("x", String(x + width / 2));
      textEl.setAttribute("y", String(y + Math.max(14, height / 2)));
      textEl.setAttribute("text-anchor", "middle");
      textEl.setAttribute("fill", "#111");
      textEl.setAttribute("font-family", "system-ui, sans-serif");
      textEl.setAttribute("font-size", "14");

      const lines = textContent.length > 0 ? textContent : [""];
      const lineHeight = 16;
      const startDy = -((lines.length - 1) * lineHeight) / 2;

      lines.forEach((line, index) => {
        const tspan = document.createElementNS("http://www.w3.org/2000/svg", "tspan");
        tspan.setAttribute("x", String(x + width / 2));
        tspan.setAttribute("dy", index === 0 ? String(startDy) : String(lineHeight));
        tspan.textContent = line;
        textEl.appendChild(tspan);
      });

      foreignObject.replaceWith(textEl);
    }
  }

  createStandaloneSvgMarkup(svg) {
    const svgClone = svg.cloneNode(true);
    svgClone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    svgClone.querySelectorAll("style, script").forEach((node) => node.remove());
    this.replaceForeignObjects(svgClone);
    this.copyComputedStyles(svg, svgClone);

    if (!svgClone.getAttribute("viewBox")) {
      const bounds = svg.getBBox();
      svgClone.setAttribute("viewBox", `0 0 ${bounds.width} ${bounds.height}`);
    }

    if (!svgClone.getAttribute("width")) {
      const bounds = svg.getBBox();
      svgClone.setAttribute("width", String(Math.max(1, Math.round(bounds.width))));
    }

    if (!svgClone.getAttribute("height")) {
      const bounds = svg.getBBox();
      svgClone.setAttribute("height", String(Math.max(1, Math.round(bounds.height))));
    }

    return new XMLSerializer().serializeToString(svgClone);
  }

  async renderDiagram() {
    if (!this.previewEl) {
      return;
    }

    const currentRender = ++this.renderVersion;
    const source = this.getRenderedSource().trim();

    this.previewEl.empty();
    this.renderRootEl = null;
    this.diagramSvgEl = null;

    if (!source) {
      this.previewEl.createDiv({
        cls: "umami-mermaid-empty",
        text: "empty mermaid file",
      });
      return;
    }

    const renderRoot = this.previewEl.createDiv({
      cls: "umami-mermaid-render-root",
    });
    this.renderRootEl = renderRoot;
    this.applyZoom();

    try {
      await MarkdownRenderer.render(
        this.app,
        `\`\`\`mermaid\n${source}\n\`\`\``,
        renderRoot,
        this.file?.path ?? "",
        this
      );

      if (currentRender !== this.renderVersion) {
        return;
      }

      const svg = renderRoot.querySelector("svg");
      if (!svg) {
        throw new Error("mermaid did not return an svg");
      }

      this.diagramSvgEl = svg;
      this.applyZoom();
    } catch (error) {
      if (currentRender !== this.renderVersion) {
        return;
      }

      renderRoot.remove();
      this.diagramSvgEl = null;
      this.previewEl.createDiv({
        cls: "umami-mermaid-error",
        text: `error rendering mermaid:\n${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
}

module.exports = class UmamiMermaidPlugin extends Plugin {
  async onload() {
    this.registerView(
      VIEW_TYPE_UMAMI_MERMAID,
      (leaf) => new UmamiMermaidView(leaf)
    );

    this.registerExtensions(["mermaid"], VIEW_TYPE_UMAMI_MERMAID);
  }

  onunload() {}
};
