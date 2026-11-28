import rfiles from '../repos/rfiles.js';
import rprojects from '../repos/rprojects.js';
import { defaultHtml } from '../other/templates.js';
import { DECORATION_FILE, NASTY_LOCK, esc, stripClarity } from '../other/util.js';

// Every unknown path falls back to the app shell, whose router renders the page (see AGENTS.md: Testing a page).
let PROJECT_REDIRECTS = '/*    /index.html    200\n';

export default class Projects {
  state = {
    list: [],
    // Local projects live in IndexedDB; the notice reminds their owners to export (dismissal is per browser).
    storageNoticeDismissed: (() => { try { return !!localStorage.getItem('webfoundry:storageNotice:dismissed') } catch { return false } })(),
    get hasLocal() { return this.list.some(x => rprojects.storage(x) === 'local') },
  };

  persistRequested = false;

  actions = {
    // Asks the browser not to evict IndexedDB (Safari drops it after 7 days without a visit).
    // Once per page load, on opening a local project: Firefox prompts, Chrome decides from engagement.
    persistStorage: async () => {
      if (this.persistRequested || !navigator.storage?.persist) return;
      this.persistRequested = true;
      try {
        if (await navigator.storage.persisted()) return true;
        return await navigator.storage.persist();
      } catch (err) {
        console.warn('navigator.storage.persist failed:', err);
        return false;
      }
    },

    dismissStorageNotice: () => {
      this.state.storageNoticeDismissed = true;
      try { localStorage.setItem('webfoundry:storageNotice:dismissed', '1') } catch {}
    },

    init: async () => {
      let { bus } = state.event;
      bus.on('projects:create:ready', async ({ project }) => {
        await post('projects.load');
        await post('projects.select', project);
      });
      bus.on('projects:mv:ready', async ({ project, newName }) => {
        await post('projects.load');
        await post('projects.select', `${newName}:${project.split(':')[1]}`);
      });
      bus.on('projects:rm:ready', async ({ project }) => {
        if (this.state.current === project) await post('projects.select', null);
        await post('app.selectPanel', 'projects');
        await post('projects.load');
      });
      bus.on('settings:global:option:ready', async ({ k, v }) => {
        if (k !== 'companion' || v) return;
        if (rprojects.storage(state.projects.current) === 'cfs') await post('projects.select', null);
      });
      await post('projects.load');
    },

    load: async () => {
      let { bus } = state.event;
      bus.emit('projects:load:start');
      this.state.list = rprojects.list();
      bus.emit('projects:load:ready');
    },

    create: async (name, opt = {}) => {
      let { bus } = state.event;
      bus.emit('projects:create:start');
      bus.emit('projects:create:prompt');
      if (name) {
        if (state.projects.list.find(x => x.split(':')[0] === name)) throw new Error(`Project already exists: ${name}`);
      } else {
        while (true) {
          let [btn, val] = await showModal('CreateProjectDialog');
          if (btn !== 'ok') return bus.emit('projects:create:cancel');
          name = val.name;
          if (val.origin) opt.decoration = { origin: val.origin };
          break;
        }
      }
      // With Companion FS the project is a workspace folder, which may already hold files (a clone, or
      // a project from another browser). Ask before scaffolding over them; other files are never touched.
      let existing = new Set();
      if (state.companion.client?.status === 'connected') {
        existing = new Set((await post('companion.rpc', 'files:list', { path: name })).map(x => x.slice(name.length + 1)));
      }
      let keep = false;
      if (existing.size) {
        let [choice] = await showModal('ChoiceDialog', {
          title: `${name}/ already exists on disk`,
          message: `It has ${existing.size === 1 ? '1 file' : `${existing.size} files`}. Keep files only adds the Webfoundry files it's missing. Overwrite replaces the ones it has (index.html, pages/index.html, AGENTS.md, wf.config.js, the webfoundry/ runtime…) with fresh copies. Other files stay as they are either way.`,
          choices: [{ value: 'no', label: 'Cancel' }, { value: 'keep', label: 'Keep files', tone: 'primary' }, { value: 'overwrite', label: 'Overwrite', tone: 'danger' }],
        });
        if (choice !== 'keep' && choice !== 'overwrite') return bus.emit('projects:create:cancel');
        keep = choice === 'keep';
      }
      let project = await loadman.run('projects.create', async () => {
        bus.emit('projects:create:confirmed', { name });
        let project = rprojects.create(name);
        let save = async (path, blob) => keep && existing.has(path) ? null : await rfiles.save(project, path, blob);
        let uuid = project.split(':')[1];
        opt.nerdfonts ??= true;
        opt.tailwind ??= true;
        opt.betterscroll ??= true;
        state.projects.list.push(project); // needed by rprojects.config
        if (!(keep && existing.has('wf.uiconfig.json'))) await rprojects.config(project, opt);
        // Decoration projects have no pages of their own: just the hooks and shared media.
        if (opt.decoration) {
          let { origin } = opt.decoration;
          let model = { version: 1, origin, startPath: '/', hooks: [] };
          await save(DECORATION_FILE, new Blob([`${JSON.stringify(model, null, 2)}\n`], { type: 'application/json' }));
          await save('media/.keep', new Blob([''], { type: 'text/plain' }));
          await save('AGENTS.md', new Blob([await (await fetch('AGENTS.md')).text()], { type: 'text/markdown' }));
          await save('wf.config.js', new Blob([await (await fetch('webfoundry/wf.config.js')).text()], { type: 'text/javascript' }));
          bus.emit('projects:create:ready', { project });
          return project;
        }
        await Promise.all(['controllers', 'components', 'media', 'pages'].map(async x => await save(`${x}/.keep`, new Blob([''], { type: 'text/plain' }))));
        await Promise.all([
          'AGENTS.md',
          'index.html',
          'webfoundry/wf.config.js',
          'webfoundry/app.js',
          'webfoundry/bimap.js',
          'webfoundry/ifdesigner.js',
          'webfoundry/head.js',
          'webfoundry/dominant.js',
          'webfoundry/tailplay4.dafuq.js',
          'webfoundry/adwaita.tw.css',
          'webfoundry/material.tw.css',
          'webfoundry/fluent.tw.css',
          'webfoundry/adwaita-icons.css',
          NASTY_LOCK, // Native export starts locked; Export native app offers to remove it.
        ].map(async x => {
          let text = await (await fetch(x)).text();
          if (x === 'index.html') text = stripClarity(text).replace('<title>Webfoundry</title>', `<title>${esc(name)}</title>`);
          let target = x;
          if (target.endsWith('/wf.config.js')) target = 'wf.config.js';
          await save(target, new Blob([text], { type: mimeLookup(x) }));
        }));
        // The stock Webfoundry logo, so native exports have a real launcher and window icon from the start.
        await Promise.all([['webfoundry/icon.png', 'icons/icon.png'], ['webfoundry/icon-256.png', 'icons/icon-256.png']].map(async ([src, dest]) => {
          await save(dest, new Blob([await (await fetch(src)).arrayBuffer()], { type: 'image/png' }));
        }));
        // Written inline: hosts like Netlify consume _redirects instead of serving it, so it can't be fetched.
        await save('_redirects', new Blob([PROJECT_REDIRECTS], { type: 'text/plain' }));
        await save('pages/index.html', new Blob([defaultHtml()], { type: 'text/html' }));
        bus.emit('projects:create:ready', { project });
        return project;
      });
      return project;
    },

    mv: async (project, newName) => {
      let { bus } = state.event;
      let [name, uuid] = project.split(':');
      bus.emit('projects:mv:start', { project });
      bus.emit('projects:mv:prompt', { project });
      if (newName) {
        if (state.projects.list.find(x => x.split(':')[0] === newName)) throw new Error(`Project already exists: ${newName}`);
      } else {
        while (true) {
          let [btn, val] = await showModal('PromptDialog', { title: 'Rename project', placeholder: 'Project name', initialValue: newName || name, allowEmpty: false, short: true });
          if (btn !== 'ok') return bus.emit('projects:mv:cancel');
          newName = val;
          if (state.projects.list.find(x => x.split(':')[0] === val)) { await showModal('InfoDialog', { title: `Project already exists.` }); continue }
          break;
        }
      }
      await loadman.run('projects.mv', async () => {
        bus.emit('projects:mv:confirmed', { project, newName });
        await rprojects.mv(project, newName);
        bus.emit('projects:mv:ready', { project, newName });
      });
    },

    rm: async project => {
      let { bus } = state.event;
      bus.emit('projects:rm:start', { project });
      bus.emit('projects:rm:confirm', { project });
      let [btn] = await showModal('ConfirmationDialog', { title: 'Delete project?' });
      if (btn !== 'yes') { bus.emit('projects:rm:cancel', { project }); return { success: true, note: `Denied by user; acknowledge non-deletion` } }
      await loadman.run('projects.rm', async () => {
        bus.emit('projects:rm:confirmed', { project });
        await rprojects.rm(project);
        bus.emit('projects:rm:ready', { project });
      });
    },

    select: project => {
      let { bus } = state.event;
      bus.emit('projects:select:start', { project });
      if (project && this.state.list.indexOf(project) === -1) {
        bus.emit('projects:select:error', { project, error: new Error(`Project not found: ${project}`) });
        return { success: false, reason: `Project not found` };
      }
      this.state.current = project;
      if (project && !state.app.demo && rprojects.storage(project) === 'local') post('projects.persistStorage');
      bus.emit('projects:select:ready', { project });
    },
  };
};
