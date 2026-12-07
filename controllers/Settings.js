import prettier from '../other/prettier.js';
import rfiles from '../repos/rfiles.js';
import rprojects from '../repos/rprojects.js';
import { getOpenAIKey, promptForOpenAIKey } from '../other/openai.js';
import { getXAIKey, promptForXAIKey } from '../other/xai.js';
import { apkSigningKeyFile, generateApkSigningKey, parseApkSigningKey } from '../nasty/apk-signing-key.js';
import { downloadBlob } from '../nasty/export-native.js';

// popt is wf.uiconfig.json plus two parts kept in the browser, which rprojects.config never writes
// back to the file: storage (localStorage) and browserOnly (IndexedDB, e.g. the APK signing key).
async function loadProjectOptions(project) {
  let popt = await rprojects.config(project);
  popt.storage = rprojects.storage(project);
  popt.browserOnly = await rprojects.browserOnly(project);
  return popt;
}

let apkKeyWarning = `Phones that already have this app installed won't accept an update signed with a different key: they'd have to uninstall it first, which deletes the app's data. Only replace the key if it was lost or leaked, and download a backup of the current one first.`;

export default class Settings {
  state = { hasOpenAIKey: false, hasXAIKey: false };

  actions = {
    init: async () => {
      let { bus } = state.event;
      this.state.hasOpenAIKey = !!getOpenAIKey();
      bus.on('settings:openaiKey:changed', ({ hasKey }) => {
        this.state.hasOpenAIKey = hasKey;
        d.update();
      });
      this.state.hasXAIKey = !!getXAIKey();
      bus.on('settings:xaiKey:changed', ({ hasKey }) => {
        this.state.hasXAIKey = hasKey;
        d.update();
      });
      this.state.opt = JSON.parse(localStorage.getItem('webfoundry:config') || 'null');
      if (!this.state.opt) {
        this.state.opt = {
          brand: true,
          toolbar: true,
          companion: false,
          companionKey: `wf-${crypto.randomUUID()}`,
          isolate: true,
        };
        await post('settings.save');
      }
      // Keep the service worker's copy of the hardened-isolation flag in sync (it can't read localStorage).
      await post('settings.syncCoi');
      document.body.classList.add('bg-cover', 'bg-center');
      if (this.state.opt.wallpaper) document.body.style.backgroundImage = `url("${state.settings.opt.wallpaper}")`;
      if (state.collab.uid !== 'master') return;
      bus.on('projects:select:ready', async () => {
        let project = state.projects.current;
        if (!project) { this.state.popt = {}; return }
        this.state.popt = await loadProjectOptions(project);
        await post('settings.fetchProjectTitle');
      });
      ['add', 'change'].forEach(x => bus.on(`files:${x}`, async ({ path }) => {
        let parts = path.split('/');
        if (state.projects.current?.split?.(':')?.[0] !== parts[0] || parts.slice(1).join('/') !== 'index.html') return;
        await post('settings.fetchProjectTitle');
      }));
      ['save', 'rm'].forEach(x => bus.on(`files:${x}`, async ({ event, path }) => {
        let project = state.projects.current;
        let name = project.split(':')[0];
        if (path !== `${name}/wf.uiconfig.json`) return;
        bus.emit('settings:projects:reload:start', { project });
        this.state.popt = await loadProjectOptions(project);
        d.update();
        bus.emit('settings:projects:reload:ready', { project, opt: this.state.popt });
      }));
      ['push', 'pull'].forEach(x => bus.on(`broadcast:files:${x}`, async ({ project }) => {
        if (state.projects.current !== project) return;
        bus.emit('settings:projects:reload:start', { project });
        this.state.popt = await loadProjectOptions(project);
        d.update();
        bus.emit('settings:projects:reload:ready', { project, opt: this.state.popt });
      }));
    },

    setOpenAIKey: async () => {
      await promptForOpenAIKey();
    },

    setXAIKey: async () => {
      await promptForXAIKey();
    },

    fetchProjectTitle: async () => {
      let blob = await rfiles.load(state.projects.current, 'index.html');
      if (!blob) return;
      let index = new DOMParser().parseFromString(await blob.text(), 'text/html');
      this.state.projectTitle = index.head?.querySelector?.('title')?.textContent;
    },

    projectTitleChanged: async () => {
      let project = state.projects.current;
      let blob = await rfiles.load(project, 'index.html');
      if (!blob) return;
      let index = new DOMParser().parseFromString(await blob.text(), 'text/html');
      if (!index.head) index.documentElement.insertAdjacentHTML('afterbegin', '<head></head>');
      if (!index.head.querySelector('title')) index.head.insertAdjacentHTML('beforeend', '<title></title>');
      index.head.querySelector('title').textContent = this.state.projectTitle;
      await rfiles.save(project, 'index.html', new Blob([await prettier(`<!doctype html>${index.documentElement.outerHTML}`, { parser: 'html' })], { type: 'text/html' }));
    },

    save: () => localStorage.setItem('webfoundry:config', JSON.stringify(this.state.opt)),

    /** Tell the service worker whether to send COOP/COEP (resolves once it has stored the flag). */
    syncCoi: async () => {
      let sw = navigator.serviceWorker?.controller;
      if (!sw) return;
      await new Promise(resolve => {
        let channel = new MessageChannel();
        let done = setTimeout(resolve, 2000);
        channel.port1.onmessage = () => {
          clearTimeout(done);
          resolve();
        };
        sw.postMessage({ type: 'webfoundry-coi', on: !!this.state.opt.coi }, [channel.port2]);
      });
    },

    /**
     * Hardened isolation: COOP same-origin + COEP credentialless on every page,
     * making the editor and previews cross-origin isolated (SharedArrayBuffer,
     * Atomics.wait). Applied by the service worker, so it takes a reload.
     */
    toggleCoi: async () => {
      let on = !this.state.opt.coi;
      let message = on
        ? 'Webfoundry will reload with hardened cross-origin site isolation on. Images, media and embeds from sites that do not allow it may stop loading, and cross-site popups (e.g. sign-in windows) lose their link to this tab. Other Webfoundry tabs switch on their next reload.'
        : 'Webfoundry will reload without hardened cross-origin site isolation. Pages that rely on SharedArrayBuffer or Atomics.wait will stop working.';
      let [btn] = await showModal('ConfirmationDialog', { title: on ? 'Turn on hardened isolation?' : 'Turn off hardened isolation?', message });
      if (btn !== 'yes') return;
      this.state.opt.coi = on;
      await post('settings.save');
      await post('settings.syncCoi');
      location.reload();
    },

    // Off, projects run on the editor's own origin, with everything it stores.
    toggleIsolate: async () => {
      if (this.state.opt.isolate) {
        let [btn] = await showModal('ConfirmationDialog', {
          title: 'Turn off cross-origin isolation?',
          message: `Any project you open will be able to read your API keys and other projects, and use the Companion to run commands on your computer. Only do this if you trust every project you open.`,
        });
        if (btn !== 'yes') return;
      }
      await post('settings.option', 'isolate');
    },

    // Lets the open project run Webfoundry itself, at any depth (see nestingAllowed in the root index.html).
    toggleNesting: async () => {
      let on = !this.state.popt.browserOnly?.nesting;
      if (on) {
        let [btn] = await showModal('ConfirmationDialog', {
          title: 'Allow nested Webfoundry?',
          message: `This project, and anything opened inside it, will be able to act as the editor of other projects whose IDs it knows, and read what their previews store. Only do this if you trust it all.`,
        });
        if (btn !== 'yes') return;
      }
      await post('settings.browserOnlyOption', 'nesting', on || undefined);
    },

    option: async (k, v, force) => {
      v ??= !this.state.opt[k];
      let { bus } = state.event;
      if (!force) {
        let prevented = false;
        await bus.emitAsync('settings:global:option:start', { k, v, preventDefault: () => prevented = true });
        if (prevented) return bus.emit('settings:global:option:abort', { k, v });
      }
      this.state.opt[k] = v;
      await post('settings.save');
      if (k === 'wallpaper') document.body.style.backgroundImage = v ? `url("${v}")` : '';
      bus.emit('settings:global:option:ready', { k, v });
    },

    projectOption: async (k, v, force) => {
      v ??= !this.state.popt[k];
      let project = state.projects.current;
      let { bus } = state.event;
      if (!force) {
        let prevented = false;
        await bus.emitAsync('settings:projects:option:start', { k, v, preventDefault: () => prevented = true });
        if (prevented) return bus.emit('settings:projects:option:abort', { k, v });
      }
      if (k === 'browserOnly') throw new Error('Use settings.browserOnlyOption for browser-only options.');
      this.state.popt[k] = v;
      if (k === 'storage') localStorage.setItem(`webfoundry:projects:storage:${project.split(':')[1]}`, v);
      else await rprojects.config(project, this.state.popt);
      bus.emit('settings:projects:option:ready', { k, v });
    },

    // Sets (or, with v undefined, removes) one of the open project's browser-only options. Host only.
    browserOnlyOption: async (k, v) => {
      if (state.collab.uid !== 'master') throw new Error('Only the host can change browser-only options.');
      let project = state.projects.current;
      let browserOnly = { ...(await rprojects.browserOnly(project)) };
      if (v === undefined) delete browserOnly[k];
      else browserOnly[k] = v;
      await rprojects.browserOnly(project, browserOnly);
      this.state.popt.browserOnly = browserOnly;
    },

    // The open project's APK signing key ({ keyPem, certPem }), generated the first time it's
    // needed. It never leaves this browser except through Export APK Key.
    apkKey: async () => {
      if (state.collab.uid !== 'master') throw new Error('Only the host can sign Android exports.');
      let apkKey = this.state.popt.browserOnly?.apkKey;
      if (apkKey) return apkKey;
      apkKey = await generateApkSigningKey(state.projects.current.split(':')[0]);
      await post('settings.browserOnlyOption', 'apkKey', apkKey);
      return apkKey;
    },

    exportApkKey: async () => {
      let generating = !this.state.popt.browserOnly?.apkKey;
      if (generating) showModal('LoadingDialog', { msg: 'Generating APK key...' });
      try {
        downloadBlob(new Blob([apkSigningKeyFile(await post('settings.apkKey'))], { type: 'application/x-pem-file' }), `${state.projects.current.split(':')[0]}-apk-key.pem`);
      } finally {
        if (generating) document.querySelector('dialog')?.remove?.();
      }
    },

    // Asks before replacing an existing key, offering a backup download. Returns whether to go on.
    confirmApkKeyReplace: async (title, confirm) => {
      if (!this.state.popt.browserOnly?.apkKey) return true;
      let [btn] = await showModal('ApkKeyDialog', { title, message: apkKeyWarning, confirm });
      return btn === 'yes';
    },

    regenerateApkKey: async () => {
      if (!(await post('settings.confirmApkKeyReplace', 'Regenerate APK key?', 'Regenerate'))) return;
      showModal('LoadingDialog', { msg: 'Generating APK key...' });
      try {
        await post('settings.browserOnlyOption', 'apkKey', await generateApkSigningKey(state.projects.current.split(':')[0]));
      } finally {
        document.querySelector('dialog')?.remove?.();
      }
      await showModal('InfoDialog', { title: 'New APK key generated. Android exports are now signed with it.' });
    },

    importApkKey: async () => {
      let input = d.html`<input class="hidden" type="file" accept=".pem,.key,.crt,.txt">`;
      let file = await new Promise(resolve => {
        input.onchange = () => resolve(input.files[0]);
        input.oncancel = () => resolve(null);
        document.body.append(input);
        input.click();
      });
      input.remove();
      if (!file) return;
      let apkKey;
      try {
        apkKey = await parseApkSigningKey(await file.text());
      } catch (err) {
        return await showModal('InfoDialog', { title: `Can't import ${file.name}: ${err.message}` });
      }
      if (apkKey.certPem === this.state.popt.browserOnly?.apkKey?.certPem) return await showModal('InfoDialog', { title: `That's already this project's APK key.` });
      if (!(await post('settings.confirmApkKeyReplace', 'Import APK key?', 'Import'))) return;
      await post('settings.browserOnlyOption', 'apkKey', apkKey);
      await showModal('InfoDialog', { title: `APK key imported. Android exports are now signed with it.` });
    },
  };
};
