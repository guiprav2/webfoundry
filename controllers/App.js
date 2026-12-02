import '../other/util.js';

export default class App {
  actions = {
    init: async () => {
      if (
        !location.hostname.includes('localhost') &&
        !/^([a-z0-9-]+--)?webfoundry\d+\.netlify\.app$/.test(location.hostname) &&
        location.hostname !== 'www.webfoundry.app' &&
        new URL(location.href).searchParams.get('isolate') == null
      ) {
        return location.href = `https://webfoundry.app/editor.html${location.search}`;
      }
      this.scrubQueryKey();
      this.state.demo = location.search.includes('demo');
      if (this.state.demo) document.body.classList.add('text-xs');
      await claimTabId();
      await navigator.serviceWorker.register('/sw.js');
      await navigator.serviceWorker.ready;
      if (!navigator.serviceWorker.controller) return location.reload();
      let register = () => navigator.serviceWorker.controller.postMessage({ type:'webfoundry-register-tab', tabId: sessionStorage.webfoundryTabId });
      navigator.serviceWorker.addEventListener('controllerchange', register);
      setInterval(register, 1000);
      register();
      this.state.mobile = (() => {
        if (typeof navigator === 'undefined') return false;
        if (navigator.userAgentData?.mobile) return true;
        let ua = navigator.userAgent || '';
        let hasCoarsePointer = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
        let hasTouchPoints = (navigator.maxTouchPoints || navigator.msMaxTouchPoints || 0) > 1;
        let mobileRe = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|Mobile/i;
        return mobileRe.test(ua) || hasCoarsePointer || hasTouchPoints;
      })();
      await post('event.init');
      await post('broadcast.init');
      await post('collab.init');
      await post('settings.init');
      let collab = location.pathname.startsWith('/collab.html');
      if (!collab) {
        await post('projects.init');
        await post('companion.init');
      }
      await post('shell.init');
      await post('files.init');
      await post('codeEditor.init');
      await post('styles.init');
      await post('designer.init');
      if (state.decoration) await post('decoration.init'); // Absent until scripts.json is next reflected.
      await post('assistant.init');
      await post('app.brandCanvasMonitor');
      (!this.state.demo && state.collab.uid === 'master' && !this.state.panel) && await post('app.selectPanel', 'projects');
      state.event.bus.on('designer:togglePreview:ready', async ({ preview }) => preview && this.state.panel === 'styles' && await post('app.selectPanel', null));
      state.event.bus.on('files:select:ready', async ({ path }) => this.state.mobile && path && await post('app.selectPanel', null));
      // Must run after designer.init so Designer is listening when the imported project's index.html gets auto-selected.
      !collab && await post('files.handleGitImportQuery');
      !collab && await post('companion.reopenAfterReload');
      // Demo mode keeps the sidebar collapsed unless nothing got opened, then offers the Sites/Apps list.
      this.state.demo && !state.projects?.current && !this.state.panel && await post('app.selectPanel', 'projects');
    },

    selectPanel: x => {
      this.state.panel = x;
      this.state.docs = false;
      state.event.bus.emit('app:selectPanel:ready', { id: x });
    },

    brandCanvasMonitor: () => {
      if (this.state.docs) return;
      try {
        let canvas = document.querySelector('#Canvas');
        if (!canvas) return;
        let empty = [...canvas.children].slice(1).every(x => x.classList.contains('hidden'));
        if (this.state.brandCanvas === empty) return;
        this.state.brandCanvas = empty;
        d.updateSync();
      } finally {
        requestAnimationFrame(async () => await post('app.brandCanvasMonitor'));
      }
    },
  };

  // Old landing links passed the API key as ?oaiKey=. Never store a key from a URL (anyone could craft
  // one to route a visitor's prompts through their account); just drop it from the address bar.
  scrubQueryKey() {
    let params = new URLSearchParams(location.search || '');
    if (!params.has('oaiKey')) return;
    params.delete('oaiKey');
    let query = params.toString();
    let target = `${location.pathname}${query ? `?${query}` : ''}${location.hash || ''}`;
    history?.replaceState?.(history.state, document.title, target);
  }
};

// The tab id routes service-worker file requests and wf CLI commands to exactly one tab. A duplicated
// browser tab inherits sessionStorage, and with it the original tab's id, so both tabs would answer to
// it. On load, ask the other tabs whether one already holds the id, and take a fresh one if so. The
// channel stays open so this tab can answer later duplicates of itself.
let tabIdChannel;
async function claimTabId() {
  let id = sessionStorage.webfoundryTabId;
  tabIdChannel ??= new BroadcastChannel('webfoundry-tab-id');
  let nonce = crypto.randomUUID();
  let taken = false;
  tabIdChannel.onmessage = ({ data }) => {
    if (data?.type === 'probe' && data.id === sessionStorage.webfoundryTabId) tabIdChannel.postMessage({ type: 'taken', nonce: data.nonce });
    else if (data?.type === 'taken' && data.nonce === nonce) taken = true;
  };
  // A new tab has no id yet, so nothing can clash with it. Only a reload or a duplicate needs to ask.
  if (id) {
    tabIdChannel.postMessage({ type: 'probe', id, nonce });
    await new Promise(pres => setTimeout(pres, 200));
  }
  if (!id || taken) sessionStorage.webfoundryTabId = crypto.randomUUID();
}
