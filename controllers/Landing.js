// Load the editor from whatever origin is serving this page, so the demo runs this same build.
// Demos are archives built by other/build-demos.js, served by this site (no Git CORS proxy on each visit).
let editorOrigin = `${location.origin}/`;

let templates = [
  {
    id: 'counter',
    label: 'Counter',
    href: `${editorOrigin}editor.html?demo&autoplay&zip=demos/counter.zip`,
  },
  {
    id: 'todomvc',
    label: 'TodoMVC',
    href: `${editorOrigin}editor.html?demo&autoplay&zip=demos/todomvc.zip`,
  },
  {
    id: 'habit-tracker',
    label: 'Habit Tracker',
    href: `${editorOrigin}editor.html?demo&autoplay&zip=demos/habit-tracker.zip`,
  },
  {
    id: 'aina',
    label: 'Aina (SRS)',
    href: `${editorOrigin}editor.html?demo&autoplay&zip=demos/aina.zip`,
  },
  {
    id: 'self',
    label: 'Webfoundry itself',
    href: `${editorOrigin}editor.html?demo&autoplay&zip=demos/webfoundry.zip`,
  },
];
let defaultTemplate = templates.find(x => x.id === 'counter');
// The editor is crippled on phones, so the landing hides the live demo below md (see max-md:hidden in
// pages/index.html). A hidden iframe still loads, so only point it at the editor on wide viewports.
// Webfoundry doesn't run on Safari, nor on iOS browsers, which are all WebKit (same vendor string).
let safari = /^Apple/.test(navigator.vendor || '');
let wideViewport = window.matchMedia('(min-width: 768px)');

export default class Landing {
  state = {
    safari,
    templates,
    currentTemplate: defaultTemplate.id,
    frameSrc: 'about:blank',
    frameCaption: defaultTemplate.href.replace(editorOrigin, ''),
    editorHost: location.host,
    frameLoaded: false,
    showDemoModal: false,
    mobileMenuOpen: false,
    linkCopied: false,
    year: new Date().getFullYear(),
  };

  actions = {
    init: () => {
      this.setFrameSrc();
      wideViewport.addEventListener('change', () => {
        this.setFrameSrc();
        d.update();
      });
      document.addEventListener('keydown', ev => {
        if (ev.key === 'Escape' && this.state.showDemoModal) this.actions.closeDemoModal();
      });
    },
    selectTemplate: (id, scroll = false) => {
      if (!this.state.templates.some(x => x.id === id)) return;
      this.state.currentTemplate = id;
      this.setFrameSrc();
      if (scroll) this.actions.scrollToDemo();
    },
    reloadFrame: () => {
      let src = this.buildFrameUrl();
      this.state.frameLoaded = false;
      this.state.frameSrc = 'about:blank';
      setTimeout(() => (this.state.frameSrc = src));
    },
    frameLoaded: () => {
      if (this.state.frameSrc === 'about:blank') return;
      this.state.frameLoaded = true;
    },
    popout: () => {
      window.open(this.buildFrameUrl(), '_blank', 'noopener,noreferrer');
    },
    openDemoModal: () => {
      this.state.showDemoModal = true;
      document.body.classList.add('overflow-hidden');
    },
    closeDemoModal: () => {
      this.state.showDemoModal = false;
      document.body.classList.remove('overflow-hidden');
    },
    // Phones get the "open on a desktop" card instead of the live editor: copy the site's address for later.
    copyLink: async () => {
      try {
        await navigator.clipboard.writeText(`${location.origin}/`);
      } catch {
        return;
      }
      this.state.linkCopied = true;
      clearTimeout(this.linkCopiedTimeout);
      this.linkCopiedTimeout = setTimeout(() => {
        this.state.linkCopied = false;
        d.update();
      }, 2000);
    },
    toggleMobileMenu: () => {
      this.state.mobileMenuOpen = !this.state.mobileMenuOpen;
    },
    closeMobileMenu: () => {
      this.state.mobileMenuOpen = false;
    },
    scrollToDemo: () => {
      let section = document.getElementById('try');
      if (!section) return;
      let reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      section.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
    },
  };

  setFrameSrc() {
    let src = wideViewport.matches && !safari ? this.buildFrameUrl() : 'about:blank';
    if (src !== this.state.frameSrc) this.state.frameLoaded = false;
    this.state.frameSrc = src;
    this.state.frameCaption = this.selectedHref().replace(editorOrigin, '');
  }

  selectedHref() {
    let selected = this.state.templates.find(
      template => template.id === this.state.currentTemplate,
    );
    return selected ? selected.href : `${editorOrigin}editor.html`;
  }

  // The iframe is same-origin, so it already shares the visitor's stored API keys; none go in the URL.
  buildFrameUrl() {
    return this.selectedHref();
  }
}
