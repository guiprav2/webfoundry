import BiMap from '../other/bimap.js';
import Boo from 'https://cdn.jsdelivr.net/npm/@camilaprav/boo@1.0.6/+esm';
import actions from '../other/actions.js';
import htmlsnap from 'https://cdn.jsdelivr.net/npm/@camilaprav/htmlsnap@0.0.16/+esm';
import morphdom from 'https://cdn.jsdelivr.net/npm/morphdom@2.7.8/+esm';
import prettier from '../other/prettier.js';
import rfiles from '../repos/rfiles.js';
import { arrayify, debounce, framePost, ifeval, isDecorationPath, isolationLabel } from '../other/util.js';
import { defaultHead } from '../other/templates.js';
import { userAction } from '../other/shadowEditors.js';

// Blue is reserved for master, so it's left out of the hues below.
let MASTER_CURSOR_COLOR = 'hsl(213 94% 68%)';
// Hues as far apart as possible, then the same hues in clearly different tones.
let CURSOR_HUES = [0, 6, 3, 9, 1, 4, 10, 2, 8, 5, 11];
let CURSOR_TONES = [[90, 55], [60, 30], [100, 80], [35, 55], [100, 40]];
let CURSOR_HUE_OFFSETS = [0, 15, 7.5, 22.5];

function cursorColor(i) {
  let n = CURSOR_HUES.length;
  let hue = CURSOR_HUES[i % n] * 30 + CURSOR_HUE_OFFSETS[Math.floor(i / (n * CURSOR_TONES.length)) % 4];
  let [saturation, lightness] = CURSOR_TONES[Math.floor(i / n) % CURSOR_TONES.length];
  return `hsl(${hue} ${saturation}% ${lightness}%)`;
}

let TAILWIND_HUES = ['red', 'orange', 'amber', 'yellow', 'lime', 'green', 'emerald', 'teal', 'cyan', 'sky', 'blue', 'indigo', 'violet', 'purple', 'fuchsia', 'pink', 'rose', 'slate', 'gray', 'zinc', 'neutral', 'stone'];
let TAILWIND_SHADES = ['50', '100', '200', '300', '400', '500', '600', '700', '800', '900', '950'];
let TEXT_COLOR_RE = new RegExp(`^text-(${TAILWIND_HUES.join('|')})-(${TAILWIND_SHADES.join('|')})$`);
let BG_COLOR_RE = new RegExp(`^bg-(${TAILWIND_HUES.join('|')})-(${TAILWIND_SHADES.join('|')})$`);
// Platform Preview = form factor (off | desktop | mobile) × OS (web | win | lin | mac | android).
let PLATFORM_OSES = ['win', 'lin', 'mac', 'android'];
// Variants are conditions on the element itself so they stack (lin:mobile:…);
// :is() keeps specificity: OS > desktop|mobile > native > bare.
let PLATFORM_VARIANTS_CSS = [
  '@custom-variant native (&:is(html:where([wf-native-preview]) *));',
  '@custom-variant desktop (&:is(html[wf-desktop-preview] *));',
  '@custom-variant mobile (&:is(html[wf-mobile-preview] *));',
  ...PLATFORM_OSES.map(os => `@custom-variant ${os} (&:is(html[wf-${os}-preview] *));`),
  '',
].join('\n');
// Earlier builds stored desktop OSes in platformPreview itself (win/lin/mac ⇒ desktop),
// and called Linux `nux`.
let legacyOs = os => (os === 'nux' ? 'lin' : os);
let platformForm = () => {
  let mode = legacyOs(state.settings.opt.platformPreview);
  if (mode === 'desktop' || mode === 'mobile') return mode;
  return PLATFORM_OSES.includes(mode) ? 'desktop' : 'off';
};
let platformOs = () => {
  let os = legacyOs(state.settings.opt.platformOs);
  if (PLATFORM_OSES.includes(os)) return os;
  let mode = legacyOs(state.settings.opt.platformPreview);
  return PLATFORM_OSES.includes(mode) ? mode : 'web';
};

let parseHueArgs = (args, fallbackCur) => {
  if (!args.length) return { cur: fallbackCur, hue: null };
  if (args.length === 1) return { cur: fallbackCur, hue: args[0] };
  return { cur: args[0] ?? fallbackCur, hue: args[1] };
};

let parseShadeArgs = (args, fallbackCur) => {
  if (!args.length) return { cur: fallbackCur, shade: null };
  if (args.length === 1) return { cur: fallbackCur, shade: args[0] };
  return { cur: args[0] ?? fallbackCur, shade: args[1] };
};

function runSave(frame, project) {
  frame.saveDebounce = null;
  frame.saveFirstPendingAt = null;
  frame.saveChain = (frame.saveChain || Promise.resolve())
    .then(() => post('designer.saveNow', frame, project))
    .catch(err => console.error('Designer save failed:', err));
}

// morphdom matches elements by their id attribute by default, and a page can repeat an id (e.g.
// right after copying an element): morphdom then keeps stale copies in the target, and the IDE
// saved those (issue duplicated-elements). Match by data-htmlsnap instead, and only where that ID is
// unique in both trees (a cloned element can carry its original's); the rest match by position.
function morphKeys(...roots) {
  let repeated = new Set();
  for (let root of roots) {
    let seen = new Set();
    for (let el of [root, ...root.querySelectorAll('[data-htmlsnap]')]) {
      let k = el.getAttribute('data-htmlsnap');
      if (k) seen.has(k) ? repeated.add(k) : seen.add(k);
    }
  }
  return { getNodeKey: n => { let k = n.getAttribute?.('data-htmlsnap'); return k && !repeated.has(k) ? k : null } };
}

export default class Designer {
  state = {
    toolbar: 'manipulation',
    list: [],
    demoHintDismissed: false, // In memory only, so a refresh shows the hint again.

    frameVisible(path) {
      let frame = this.list.find(x => x.path === path);
      return state.files.current === path && frame.ready;
    },

    src(path) {
      let frame = this.list.find(x => x.path === path);
      // about:blank until frameAttach has sandboxed the iframe, so the site never loads unsandboxed.
      if (frame.decoration) return frame.attached ? frame.decoration.url : 'about:blank';
      let [name, uuid] = state.projects.current.split(':');
      if (frame.preview) path = path.slice('pages/'.length);
      let fullpath = `/${frame.preview ? 'preview' : 'files'}/${sessionStorage.webfoundryTabId}/${name}:${uuid}/${path}`;
      // Hardened isolation: the project origin's service worker adds COOP/COEP when it sees coi=1.
      let coi = state.settings.opt.coi ? 'coi=1' : '';
      if (!state.settings.opt.isolate) return coi ? `${fullpath}?${coi}` : fullpath;
      let sub = isolationLabel(state.projects.current);
      let host = location.hostname;
      let parts = host.split('.');
      let root;
      if (/^localhost(:\d+)?$/.test(host)) root = host;
      else if (/\.webfoundry\d*\.netlify\.app$/i.test(host)) root = parts.slice(1).join('.');
      else if (/^([a-z0-9]+--)?webfoundry\d+\.webfoundry\.app$/i.test(host)) root = parts.slice(-2).join('.');
      else if (/\.webfoundry\.app$/i.test(host)) root = parts.slice(-2).join('.');
      else root = parts.slice(-2).join('.');
      if (location.port) root += `:${location.port}`;
      return `${location.protocol}//${sub}.${root}${fullpath}?isolate=${location.origin}${coi ? '&' + coi : ''}`;
    },

    get current() { return this.list.find(x => x.path === state.files.current) },
    get open() { return this.current?.ready },
    // The frame actions operate on: `current`, unless a page-targeted command is running (see other/shadowEditors.js).
    scoped: null,
    get target() { return this.scoped ?? this.current },
    get targetOpen() { return this.target?.ready },
    frameWidth: 'calc(100% - 1rem)',
    frameHeight: '100%',
    clipboards: {},
    cursorColors: { master: MASTER_CURSOR_COLOR }, // Handed out by the host in order of appearance, so every client agrees.
    fadedCursors: [], // Idle agent cursors, decided by the host.

    // Rendered size of the single selected element ("300x200"), measured inside the page iframe.
    selSize: null,
    // Scroll the canvas to an agent's selection while you have none of your own ("f" toggles).
    // Off on every load, never persisted.
    followAgents: true, // On by default: the user sees what agents are doing as they do it.

    get tagLabel() {
      let s = this.current.cursors[state.collab.uid];
      if (s?.length !== 1) return 'Tag';
      return `<${this.current.map.get(s[0]).tagName.toLowerCase()}>`;
    },

    selClass: cls => (this.state.current.cursors[state.collab.uid] || []).filter(x => {
      x = this.state.current.map.get(x);
      if (typeof cls === 'string') return x.classList.contains(cls);
      for (let y of x.classList) if (cls.test(y)) return true;
      return false;
    }).length,

    get selHue() {
      let ss = (this.current.cursors[state.collab.uid] || []).map(x => this.current.map.get(x));
      for (let s of ss) for (let cls of s.classList) { let match = cls.match(TEXT_COLOR_RE); if (match) return match[1] }
    },

    get selBgHue() {
      let ss = (this.current.cursors[state.collab.uid] || []).map(x => this.current.map.get(x));
      for (let s of ss) for (let cls of s.classList) { let match = cls.match(BG_COLOR_RE); if (match) return match[1] }
    },

    // True when the htmlsnap mirror has native:*, desktop:*, mobile:*, or OS (win/lin/mac/android) variants —
    // drives the platform radiogroup and Desktop/Mobile Preview controls next to refresh.
    // Normalized Platform Preview for toolbar bindings (legacy values folded in).
    get platformOs() { return platformOs() },
    get platformForm() { return platformForm() },

    get hasPlatformClasses() {
      let doc = this.current?.doc;
      if (!doc) return false;
      for (let el of doc.querySelectorAll('[class]')) {
        for (let cls of el.classList) {
          if (/(?:^|:)(?:native|desktop|mobile|win|lin|mac|android):/.test(cls)) return true;
        }
      }
      return false;
    },
  };

  actions = {
    measureSelection: async () => {
      let frame = this.state.current;
      let s = frame?.cursors?.[state.collab.uid];
      let size = null;
      if (frame?.ready && !frame.preview && s?.length === 1 && frame.el?.contentWindow && !document.hidden) {
        if (frame.measuring) return;
        frame.measuring = true;
        try {
          // Plain 'eval' message so it also works with older per-project copies of ifdesigner.js.
          let origin = new URL(frame.el.src).origin;
          let rpcid = crypto.randomUUID();
          size = await new Promise(resolve => {
            let timer = setTimeout(() => done(null), 1000);
            let done = x => { clearTimeout(timer); removeEventListener('message', listener); resolve(x) };
            let listener = ev => ev.origin === origin && ev.data?.type === 'eval:res' && ev.data.rpcid === rpcid && done(ev.data.result ?? null);
            addEventListener('message', listener);
            framePost(frame, { type: 'eval', rpcid, args: { id: s[0] }, fn: `
              let el = state.map?.get?.(args.id);
              if (!el?.getBoundingClientRect) return null;
              let r = el.getBoundingClientRect();
              return \`\${Math.round(r.width)}x\${Math.round(r.height)}\`;
            ` });
          });
        } finally {
          frame.measuring = false;
        }
        if (this.state.current !== frame) return;
      }
      if (this.state.selSize === size) return;
      this.state.selSize = size;
      d.update();
    },

    init: async () => {
      let { bus } = state.event;
      {
        let res = await fetch('other/gfonts.json');
        let raw = await res.json();
        let idx = { 'Serif': [], 'Sans-serif': [], 'Monospace': [], 'Display': [], 'Handwriting': [] };
        let mapCat = { 'serif': 'Serif', 'sans-serif': 'Sans-serif', 'monospace': 'Monospace', 'display': 'Display', 'handwriting': 'Handwriting' };
        for (let [name, meta] of Object.entries(raw || {})) {
          let key = mapCat[(meta?.category || '').toLowerCase()] || null;
          if (key) idx[key].push(name);
        }
        this.state.gfontsreg = idx;
      }
      bus.on('projects:select:ready', async () => await post('designer.reset'));
      setInterval(() => this.actions.measureSelection().catch(() => {}), 250);
      bus.on('files:select:ready', async ({ path }) => await post('designer.select', path));
      bus.on('settings:projects:option:ready', async () => await post('designer.refresh'));
      bus.on('files:change', async ({ path }) => {
        if (!state.projects.current) return; // ???
        let name = state.projects.current.split(':')[0];
        if (!path.startsWith(`${name}/`)) return;
        //this.state.open && state.files.current === path.slice(`${name}/`.length) && await post('designer.repatch');
      });
      bus.on('files:rm', async ({ path }) => {
        let name = state.projects.current.split(':')[0];
        if (!path.startsWith(`${name}/`)) return;
        path = path.slice(`${name}/`.length);
        if (state.files.current === path) { await post('files.select', null); this.state.list = this.state.list.filter(x => x.path !== path); d.update() }
      });
      bus.on('files:reflect:ready', async ({ project, templates }) => {
        if (state.projects.current !== project) return;
        for (let x of this.state.list) if (!x.decoration) framePost(x, { type: 'templates', templates });
      });
      addEventListener('message', async ev => {
        if (location.origin !== ev.origin) {
          let url = new URL(ev.origin);
          let parts = url.hostname.split('.');
          let domain = parts.slice(1).join('.');
          let project = parts[0];
          if (!/^webfoundry.app|webfoundry\d+\.netlify\.app|localhost$/.test(domain)) return;
          if (!state.projects.current || isolationLabel(state.projects.current) !== project) return; // FIXME: Also check path.
        }
        await post('designer.frameMessage', ev.data);
      });
      addEventListener(state.app.mobile ? 'input' : 'keydown', async ev => await post('designer.keydown', ev), true);
      // Catch up on a file selected before our files:select:ready listener existed.
      if (state.files.current?.endsWith?.('.html') || isDecorationPath(state.files.current)) post('designer.select', state.files.current);
    },

    frameMessage: async data => {
      let project = state.projects.current;
      let frame = this.state.list.find(x => x.path === data.path);
      if (!frame && /^(ready|htmlsnap)$/.test(data.type)) return; // A late message from a frame that was closed.
      switch (data.type) {
        case 'ready':
          if (data.status !== 200) return frame.reject(data.error);
          // A decoration frame opens on its first snapshot: listeners expect a mirror to exist.
          if (frame.decoration) await post('decoration.frameReady', frame);
          else { frame.ready = true; frame.resolve() }
          await post('designer.applyPlatformPreview', frame);
          await post('designer.sync', frame);
          if (state.collab.uid !== 'master') await post('collab.peerFrameReady', frame);
          if (!frame.decoration) await post('files.reflect'); // For templates.
          break;
        case 'htmlsnap': {
          frame.snap = data.snap;
          let doc = new DOMParser().parseFromString(data.snap, 'text/html');
          if (!frame.doc || frame.newPage) {
            frame.doc = doc;
            if (frame.newPage) frame.map = new BiMap();
            frame.newPage = false;
          } else {
            morphdom(frame.doc.head, doc.head, morphKeys(frame.doc.head, doc.head));
            // A decorated site's body can have any number of root elements.
            if (frame.decoration) morphdom(frame.doc.body, doc.body, morphKeys(frame.doc.body, doc.body));
            else morphdom(frame.doc.body.firstElementChild, doc.body.firstElementChild, morphKeys(frame.doc.body.firstElementChild, doc.body.firstElementChild));
          }
          htmlsnap(frame.doc.documentElement, { idtrack: true, map: frame.map });
          if (frame.decoration && !frame.ready) { frame.ready = true; frame.resolve() }
          state.collab.uid === 'master' && await post('designer.save', frame);
          await post('designer.applyPlatformPreview', frame);
          await post('designer.sync', frame);
          d.update();
          state.event.bus.emit('designer:htmlsnap:ready', { project, frame });
          break;
        }
        case 'keydown': await post('designer.keydown', data); break;
        case 'action':
          // ifdesigner preventDefault()s mousedown, so clicking the canvas never moves focus.
          // When the editor is itself embedded (e.g. the landing page demo), focus would stay
          // in the embedding page and our keydown shortcuts would never fire.
          if (data.key === 'changeSelection' && !document.hasFocus()) window.focus();
          await userAction(() => actions[data.key].handler(data));
          break;
      }
    },

    select: async (path, { shadow = false } = {}) => {
      let existing = this.state.list.find(x => x.path === path);
      if (existing && !shadow) existing.shadow = false; // The user opened it.
      if (existing || !(path?.endsWith?.('.html') || isDecorationPath(path))) return;
      if (!shadow) state.app.docs = false;
      d.update();
      let { bus } = state.event;
      let project = state.projects.current;
      let decoration = null;
      if (isDecorationPath(path)) {
        decoration = await post('decoration.open');
        if (!decoration) return bus.emit('designer:select:error', { project, path, err: new Error('Decoration extension unavailable') });
      }
      // The landing demo opens pages running, so visitors don't land on raw {{...}} templates.
      // Preview renders from webfoundry/templates.json, which a brand-new project doesn't have yet.
      let preview = !!state.app.demo && !shadow && !decoration;
      if (preview) await post('files.reflect');
      if (this.state.list.find(x => x.path === path)) return; // Opened meanwhile.
      let p = Promise.withResolvers();
      this.state.list.push({
        path,
        decoration,
        shadow,
        get html() { return this.doc?.documentElement },
        get head() { return this.doc?.head },
        get body() { return this.doc?.body },
        get root() { return this.decoration ? this.body : this.body?.firstElementChild },
        preview,
        mutobs: null,
        snap: null,
        map: new BiMap(),
        cursors: {},
        lastCursors: {},
        overlays: {},
        history: {},
        ihistory: {},
        resolve: p.resolve,
        reject: p.reject,
      });
      d.update();
      setTimeout(() => p.reject(new Error(`Frame wait timeout`)), 30000);
      if (shadow) { // Loads out of sight: no spinner or events, unless the user opened the page meanwhile.
        let frame = this.state.list.find(x => x.path === path);
        try { await p.promise; if (!frame.shadow) bus.emit('designer:select:ready', { project, path }) }
        catch (err) {
          console.error(err);
          this.state.list = this.state.list.filter(x => x.path !== path);
          d.update();
          if (!frame.shadow) bus.emit('designer:select:error', { project, path, err });
        }
        return;
      }
      await loadman.run('designer.select', async () => {
        try { await p.promise; bus.emit('designer:select:ready', { project, path }) }
        catch (err) { console.error(err); this.state.list = this.state.list.filter(x => x.path !== path); bus.emit('designer:select:error', { project, path, err }) }
      }, true);
    },

    hookFrameWidth: el => d.el(el, { style: { width: () => this.state.frameWidth } }),

    frameAttach: (path, el) => {
      let frame = this.state.list.find(x => x.path === path);
      if (!frame) throw new Error(`Designer frame not found: ${path}`);
      frame.el = el;
      if (frame.decoration) {
        // Without allow-top-navigation, a site's framebuster can't navigate the editor away.
        el.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads allow-pointer-lock allow-presentation');
        frame.attached = true;
        d.update();
      }
    },

    frameLoaded: async (path, err) => {
      let frame = this.state.list.find(x => x.path === path);
      if (!frame) throw new Error(`Designer frame not found: ${path}`);
      if (!frame.el) return; // ???
      if (frame.decoration && !frame.attached) return;
      let { bus } = state.event;
      if (err) { frame.reject(err); bus.emit('designer:frame:error', { frame, err }); return }
      if (!frame.heightHooked) { d.el(frame.el, { style: { height: () => this.state.frameHeight } }); frame.heightHooked = true }
      bus.emit('designer:frameLoaded:ready', { frame });
    },

    // The host hands out colors; peers receive them through collab sync.
    assignCursorColors: keys => {
      if (state.collab.uid !== 'master') return;
      let colors = this.state.cursorColors;
      for (let k of keys) colors[k] ??= cursorColor(Object.keys(colors).length);
    },

    // Switches to the page an agent is selecting in and scrolls to its selection there.
    followAgentTo: async (path, cur) => {
      if (state.files.current !== path) await post('files.select', path);
      // A background page reloads when it comes up; wait until it's current and ready.
      let frame;
      for (let i = 0; i < 100; i++) {
        frame = this.state.list.find(x => x.path === path);
        if (frame?.ready && frame === this.state.current) break;
        await new Promise(pres => setTimeout(pres, 100));
      }
      if (!frame?.ready || frame !== this.state.current) return;
      // Coming up can reload the frame after it reports ready, so the hint rides along with every
      // sync for a few seconds; the canvas acts on each token once per loaded document.
      let hint = frame.followCursor = { cur, token: `${Date.now()}:${Math.random()}` };
      setTimeout(() => { if (frame.followCursor === hint) frame.followCursor = null }, 5000);
      await post('designer.sync', frame);
    },

    sync: frame => (this.actions.assignCursorColors(Object.keys(frame.cursors).filter(k => frame.cursors[k]?.length)), framePost(frame, {
      type: 'state',
      cursorColors: this.state.cursorColors,
      fadedCursors: this.state.fadedCursors,
      collab: { uid: state.collab.uid, rtc: { presence: state.collab.rtc?.presence } },
      cursors: frame.cursors,
      // Re-apply after ready/htmlsnap; isolate iframes cannot use contentDocument.
      platformPreview: platformForm(),
      platformOs: platformOs(),
      followAgents: this.state.followAgents,
      // Scroll to this cursor's selection even though it didn't change (followAgentTo).
      followCursor: frame.followCursor,
    })),

    // The host owns this toggle in collab sessions: peers ask it, and its sync tells everyone.
    toggleFollowAgents: async on => {
      if (state.collab.uid !== 'master') return state.collab.rtc?.send?.({ type: 'cmd', k: 'toggleFollowAgents', on });
      this.state.followAgents = on ?? !this.state.followAgents;
      for (let frame of this.state.list) if (frame.ready) await post('designer.sync', frame);
      await post('collab.sync');
      return this.state.followAgents;
    },

    // Peers: the host's follow and platform preview settings, from its sync (not saved locally).
    applyHostView: async ({ followAgents, platformPreview, platformOs: os }) => {
      let changed = this.state.followAgents !== !!followAgents
        || state.settings.opt.platformPreview !== platformPreview || state.settings.opt.platformOs !== os;
      if (!changed) return;
      this.state.followAgents = !!followAgents;
      state.settings.opt.platformPreview = platformPreview;
      state.settings.opt.platformOs = os;
      await post('designer.applyPlatformPreview');
      for (let frame of this.state.list) if (frame.ready) await post('designer.sync', frame);
      d.update();
    },

    resize: ev => {
      // post() runs this after an await, too late for setPointerCapture to take, so moves would go
      // to the page iframe under the cursor. Mute the iframes and listen on window instead.
      let frames = [...document.querySelectorAll('iframe')].filter(x => x.style.pointerEvents !== 'none');
      for (let x of frames) x.style.pointerEvents = 'none';
      let canvas = document.querySelector('#Canvas');
      let crect = canvas.getBoundingClientRect();
      let lpadder = document.querySelector('.Designer-leftPadder');
      let move = mev => {
        if (!mev.buttons) return end(); // Released before this action ran.
        let ifrect = document.querySelector('.Designer-activeFrame').getBoundingClientRect();
        let w = `${Math.max(320, (mev.clientX - (crect.left + crect.width / 2)) * 2)}px`;
        if (parseInt(w, 10) >= crect.width - 16) w = '100%';
        this.state.frameWidth = `min(100% - 1rem, ${w})`;
        d.updateSync();
        let ifs = getComputedStyle(document.querySelector('.Designer-activeFrame'));
        let ifw = Number(ifs.width.replace(/px$/, ''));
        this.state.frameHeight = ifw < 640 ? `min(100%, ${ifw * 1.666}px)` : '100%';
        d.updateSync();
        ifs = getComputedStyle(document.querySelector('.Designer-activeFrame'));
        state.event.bus.emit('designer:resize:ready', { width: ifs.width, height: ifs.height });
      };
      let end = () => {
        removeEventListener('pointermove', move);
        removeEventListener('pointerup', end);
        removeEventListener('pointercancel', end);
        for (let x of frames) x.style.pointerEvents = '';
      };
      addEventListener('pointermove', move);
      addEventListener('pointerup', end);
      addEventListener('pointercancel', end);
    },

    toggleMobileKeyboard: async () => {
      if (!state.app.mobile) return;
      let input = (() => {
        if (this.state.mobileKeyboardInput) return this.state.mobileKeyboardInput;
        let input = document.createElement('input');
        input.type = 'text';
        input.id = 'DesignerMobileKeyboardLock';
        input.inputMode = 'text';
        input.setAttribute('autocomplete', 'off');
        input.setAttribute('autocapitalize', 'off');
        Object.assign(input.style, { position: 'fixed', top: '50vh', left: 0, width: '1px', height: '1px', opacity: 0, pointerEvents: 'none', border: 0, padding: 0 });
        input.addEventListener('focus', () => input.setSelectionRange?.(input.value.length, input.value.length));
        input.addEventListener('input', () => { input.value = ''; input.setSelectionRange?.(input.value.length, input.value.length) });
        document.body.append(input);
        input.addEventListener('blur', () => { input.remove(); this.state.mobileKeyboardInput = null });
        this.state.mobileKeyboardInput = input;
        return input;
      })();
      if (this.state.current?.cursors?.[state.collab.uid]?.length && document.activeElement !== input) {
        input.focus({ preventScroll: true });
        input.setSelectionRange?.(input.value.length, input.value.length);
      }
    },

    toolbar: async (k, params) => {
      if (/^(manipulation|tailwind)$/.test(k)) { this.state.toolbar = k; return }
      await userAction(() => actions[k].handler({ cur: state.collab.uid, ...params }));
    },

    gfontCategory: x => { this.state.gfontCategory = x; this.state.gfonts = []; document.querySelector('#GFontFocus')?.focus?.() },

    gfontKeyUp: ev => {
      let q = ev.target.value.trim().toLowerCase();
      let list = this.state.gfontsreg[this.state.gfontCategory] || [];
      this.state.gfonts = list.filter(x => x.toLowerCase().includes(q)).map(x => ({ name: x }));
      d.update();
    },

    gfontSample: (x, fnt) => setTimeout(() => x.classList.add(`gfont-[${fnt.replaceAll(' ', '_')}]`), [...x.parentElement.children].indexOf(x) * 200),

    keydown: async ev => {
      let activeEl = document.activeElement;
      let activeTag = activeEl?.tagName || '';
      let isLockInput = activeEl?.id === 'DesignerMobileKeyboardLock';
      if (!isLockInput && /^input|textarea$/i.test(activeTag)) {
        if (ev.key === 'Escape' && !ev.target?.closest?.('.CodeMirror, .lighted')) ev.target.blur();
        return;
      }
      let key = ev.key || ev.data;
      if (ev.altKey && ev.key !== 'Alt') key = `Alt-${key}`;
      if (ev.ctrlKey && ev.key !== 'Control') key = `Ctrl-${key}`;
      if (key === 'Control') key = 'Ctrl';
      let [k, cmd] = [...Object.entries(actions)].find(kv => arrayify(kv[1].shortcut).includes(key)) || [];
      if (!cmd) return;
      await userAction(async () => {
        if (cmd?.disabled?.({ cur: state.collab.uid })?.filter?.(Boolean)?.length) return;
        ev?.preventDefault?.();
        await cmd.handler({ cur: state.collab.uid });
      });
    },

    // An entry is a function: entry(false) undoes it, entry(true) redoes it. Page edits are
    // recorded as the DOM mutations op(true) makes (see historyRecorder in ifdesigner.js) and
    // replayed from that, so undo restores exactly what was there. Edits run one at a time,
    // so a recording never picks up another cursor's edit.
    pushHistory: async (cur, op) => {
      let frame = this.state.target;
      let push = entry => {
        frame.history[cur] ??= [];
        frame.ihistory[cur] ??= 0;
        let dropped = frame.history[cur].splice(frame.ihistory[cur]).map(x => x.rec).filter(Boolean);
        dropped.length && ifeval(({ args }) => { state.history?.drop?.(args.dropped) }, { dropped }).catch(() => {});
        frame.history[cur].push(entry);
        ++frame.ihistory[cur];
      };
      // Decoration hooks are a model rather than page DOM: their ops undo themselves.
      if (frame.decoration) { await op(true); return push(op) }
      let prev = this.historyLock;
      let release;
      this.historyLock = new Promise(resolve => release = resolve);
      await prev;
      try {
        let before = [...(frame.cursors[cur] || [])];
        let recording = await ifeval(() => { if (!state.history) return false; state.history.start(); return true });
        if (!recording) { await op(true); return push(op) }
        let rec = null;
        try { await op(true) }
        finally { rec = await ifeval(() => { return state.history.stop() }) }
        if (!rec) return;
        let after = [...(frame.cursors[cur] || [])];
        let entry = async apply => {
          let ok = await ifeval(({ args }) => { return state.history[args.apply ? 'redo' : 'undo'](args.rec) }, { rec, apply });
          if (ok) await actions.changeSelection.handler({ cur, s: apply ? after : before });
        };
        entry.rec = rec;
        push(entry);
      } finally {
        release();
      }
    },

    // Debounced per frame (a shared debounce let any other open, constantly-mutating
    // page starve this one's saves), with a max wait so a page that keeps mutating
    // still gets flushed. Saves are chained per frame so they land in order.
    save: frame => {
      if (frame.decoration) return; // Hooks persist through the decoration controller.
      clearTimeout(frame.saveDebounce);
      let project = state.projects.current;
      let now = Date.now();
      frame.saveFirstPendingAt ??= now;
      let delay = Math.max(0, Math.min(200, frame.saveFirstPendingAt + 1000 - now));
      frame.saveDebounce = setTimeout(() => runSave(frame, project), delay);
    },

    // Run any pending save now and wait for in-flight ones (and the templates.json reflect) to land.
    flushSave: async (frame = this.state.current) => {
      if (!frame) return;
      if (frame.saveDebounce) { clearTimeout(frame.saveDebounce); runSave(frame, state.projects.current) }
      await frame.saveChain;
    },

    saveNow: async (frame, project = state.projects.current) => {
      let body = frame.body.cloneNode(true);
      body.querySelectorAll('.wf-cursor').forEach(x => x.remove());
      body.querySelectorAll('*').forEach(x => x.removeAttribute('data-htmlsnap'));
      body.removeAttribute('data-htmlsnap');
      body.style.display = 'none';
      let betterscroll = true;
      let html = `<!doctype html><html>${defaultHead({ title: frame.head.querySelector('title')?.textContent })}${body.outerHTML}</html>`;
      if (frame.lastSavedHtml === html) return;
      frame.lastSavedHtml = html;
      clearTimeout(frame.saveTimeout);
      frame.saveTimeout = setTimeout(() => frame.saveTimeout = null, 5000);
      await rfiles.save(project, frame.path, new Blob([html], { type: 'text/html' }));
      let phtml = (await prettier(html, { parser: 'html' })).replace(/\{\{[\s\S]*?\}\}/g, m => m .replace(/[\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').replace(/\{\{\s*/g, '{{').replace(/\s*\}\}/g, '}}'));
      if (phtml !== html) await rfiles.save(project, frame.path, new Blob([phtml], { type: 'text/html' }));
      // Preview renders from webfoundry/templates.json. For local projects nothing else
      // rebuilds it after our own save (BroadcastChannel never echoes to the sender tab).
      if (state.projects.current === project) await post('files.reflect');
      state.event.bus.emit('designer:save:ready', { project, path: frame.path });
    },

    // Local to whoever presses it, host or peer: preview isn't part of collab sync.
    togglePreview: async () => {
      let frame = this.state.current;
      if (frame.decoration) return await post('decoration.togglePreview');
      await post('designer.flushSave', frame);
      let p = Promise.withResolvers();
      Object.assign(frame, { ready: false, resolve: p.resolve, reject: p.reject, preview: !frame.preview });
      this.state.demoHintDismissed = true;
      d.update();
      setTimeout(() => p.reject(new Error(`Frame wait timeout`)), 30000);
      return await loadman.run('designer.togglePreview', async () => {
        await p.promise;
        state.event.bus.emit('designer:togglePreview:ready', { preview: frame.preview });
        return { success: true, note: frame.preview ? `Preview toggled on` : `Preview toggled off` };
      });
    },

    // Demo mode's "Click for edit mode" hint: pinned beside the Pause button (the icon sidebar
    // scrolls, so it can't live inside it) and nudging left and right until the first toggle.
    attachDemoHint: el => {
      // `translate`, not `transform`: Tailwind v4's -translate-y-1/2 sets translate, and the two would add up.
      el.animate([{ translate: '0 -50%' }, { translate: '8px -50%' }], { duration: 650, iterations: Infinity, direction: 'alternate', easing: 'ease-in-out' });
      let place = () => {
        if (!el.isConnected) return;
        let r = document.querySelector('.IconsSidebar-pauseBtn')?.getBoundingClientRect?.();
        if (r) Object.assign(el.style, { left: `${r.right + 10}px`, top: `${r.top + r.height / 2}px` });
        requestAnimationFrame(place);
      };
      place();
    },

    reset: async () => { this.state.list = []; await post('designer.toggleMobileKeyboard') },

    refresh: async () => {
      let frame = this.state.current;
      if (frame.decoration) return await post('decoration.reload');
      await post('designer.flushSave', frame);
      let p = Promise.withResolvers();
      Object.assign(frame, { ready: false, resolve: p.resolve, reject: p.reject });
      d.update();
      await loadman.run('designer.refresh', async () => { frame.el.src = frame.el.src; await p.promise });
    },

    // Gate native:/desktop:/mobile: via html preview attrs inside the preview iframe.
    // Isolate (default) is cross-origin — use ifdesigner eval + platformPreview message.
    applyPlatformPreview: (frame = this.state.current) => {
      let win = frame?.el?.contentWindow;
      if (!win || !frame?.el?.src || frame.decoration) return;
      let mode = platformForm();
      let os = platformOs();
      let origin = new URL(frame.el.src).origin;
      // Self-contained so it also works on projects whose head.js/ifdesigner.js are stale.
      let fn = `let s = document.querySelector('style.wf-platform-variants');
if (!s) {
  s = document.createElement('style');
  s.type = 'text/tailwindcss';
  s.className = 'wf-platform-variants';
  document.head.append(s);
}
if (s.textContent !== args.variants) s.textContent = args.variants;
// Theme utilities (adw-*, and-*): projects created before them have a head.js
// that never loads them; fetch through the project (the IDE serves missing files).
// Appended once with content (no empty placeholder → one Tailwind recompile each);
// window.wfThemeLoads is shared with head.js so neither loads a theme twice.
let loads = (window.wfThemeLoads ??= new Map());
for (let [key, name] of Object.entries(args.themes)) {
  if (loads.has(name) || document.querySelector('style.wf-' + name)) continue;
  if (!document.querySelector('[class*="' + key + '-"]')) continue;
  // head.js defines wfProjectUrl; pages whose head.js predates it still set rootPrefix.
  let url = window.wfProjectUrl ? wfProjectUrl('webfoundry/' + name + '.tw.css') : (window.rootPrefix || '').replace(/[/]$/, '') + '/webfoundry/' + name + '.tw.css'; // [/]: this is template-literal source
  loads.set(name, fetch(url).then(r => (r.ok ? r.text() : '')).then(css => {
    if (!css || document.querySelector('style.wf-' + name)) return;
    let t = document.createElement('style');
    t.type = 'text/tailwindcss';
    t.className = 'wf-' + name;
    t.textContent = css;
    document.head.append(t);
    // Same Inter weights head.js loads with Material (exports bundle them).
    if (name === 'material' && !document.querySelector('link.wf-material-fonts')) {
      let link = document.createElement('link');
      link.className = 'wf-material-fonts';
      link.rel = 'stylesheet';
      link.href = 'https://fonts.googleapis.com/css2?family=Inter:wght@400;500;700&display=swap';
      document.head.append(link);
    }
  }).catch(() => {}));
}
let root = document.documentElement;
for (let x of ['desktop', 'mobile', 'native', ...args.oses]) root.removeAttribute('wf-' + x + '-preview');
if (args.mode !== 'off') {
  root.setAttribute('wf-native-preview', '');
  root.setAttribute('wf-' + args.mode + '-preview', '');
  if (args.oses.includes(args.os)) root.setAttribute('wf-' + args.os + '-preview', '');
}`;
      win.postMessage({ type: 'eval', fn, rpcid: crypto.randomUUID(), args: { mode, os, oses: PLATFORM_OSES, variants: PLATFORM_VARIANTS_CSS, themes: { adw: 'adwaita', and: 'material', win: 'fluent' } } }, origin);
      win.postMessage({ type: 'platformPreview', mode, os }, origin);
    },

    // Form factor: off | desktop | mobile. Turning it off returns to plain Web.
    setPlatformPreview: async (mode) => {
      if (PLATFORM_OSES.includes(legacyOs(mode))) return await post('designer.setPlatformOs', mode); // legacy OS-as-mode
      if (state.collab.uid !== 'master') return state.collab.rtc?.send?.({ type: 'cmd', k: 'setPlatformPreview', mode });
      if (mode !== 'off' && mode !== 'desktop' && mode !== 'mobile') {
        throw new Error('platform preview mode must be desktop, mobile, or off');
      }
      await post('settings.option', 'platformPreview', mode);
      if (mode === 'off' && platformOs() !== 'web') await post('settings.option', 'platformOs', 'web');
      await post('designer.applyPlatformPreview');
      await post('collab.sync');
      d.update();
    },

    // OS radiogroup: web | win | lin | mac | android. Web is the plain browser (no
    // platform variants); an OS needs a form factor, defaulting to mobile on Android.
    setPlatformOs: async (os) => {
      os = legacyOs(os);
      if (os !== 'web' && !PLATFORM_OSES.includes(os)) {
        throw new Error('platform OS must be web, win, lin, mac, or android');
      }
      if (state.collab.uid !== 'master') return state.collab.rtc?.send?.({ type: 'cmd', k: 'setPlatformOs', os });
      await post('settings.option', 'platformOs', os);
      if (os === 'web') await post('settings.option', 'platformPreview', 'off');
      else if (platformForm() === 'off') await post('settings.option', 'platformPreview', os === 'android' ? 'mobile' : 'desktop');
      else if (platformForm() !== state.settings.opt.platformPreview) await post('settings.option', 'platformPreview', platformForm());
      await post('designer.applyPlatformPreview');
      await post('collab.sync');
      d.update();
    },

    togglePlatformPreview: async (mode) => {
      let next = platformForm() === mode ? 'off' : mode;
      await post('designer.setPlatformPreview', next);
    },
  };
};
