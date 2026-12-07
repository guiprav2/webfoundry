import lf from 'https://cdn.jsdelivr.net/npm/localforage@1.10.0/+esm';
import rfiles from './rfiles.js';

class ProjectsRepository {
  list() {
    let ret = [];
    for (let [k, v] of Object.entries(localStorage)) {
      if (!k.startsWith('webfoundry:projects:link:')) continue;
      ret.push(`${k.slice('webfoundry:projects:link:'.length)}:${v}`);
    }
    return ret.sort((a, b) => a.split(':')[0].localeCompare(b.split(':')[0]));
  }

  create(name, uuid = crypto.randomUUID()) {
    if (state.projects.list.find(x => x.split(':')[0] === name)) throw new Error(`Project already exists: ${name}`);
    localStorage.setItem(`webfoundry:projects:link:${name}`, uuid);
    localStorage.setItem(`webfoundry:projects:storage:${uuid}`, state.companion.client?.status !== 'connected' ? 'local' : 'cfs');
    return `${name}:${uuid}`;
  }

  storage(project, value) {
    let uuid = project.split(':')[1];
    if (value === undefined) return localStorage.getItem(`webfoundry:projects:storage:${uuid}`);
    localStorage.setItem(`webfoundry:projects:storage:${uuid}`, value);
  }

  // wf.uiconfig.json is a project file, so deploys, git, ZIPs, collab and native exports all carry
  // it. storage lives in localStorage and browserOnly in IndexedDB (see browserOnly below), so neither is
  // ever written here, even when the caller passes the whole of state.settings.popt.
  async config(project, opt) {
    if (!opt) {
      let blob = await rfiles.load(project, 'wf.uiconfig.json');
      let { storage, browserOnly, ...ret } = blob ? JSON.parse(await blob.text()) : {};
      return ret;
    }
    let { storage, browserOnly, ...saved } = opt;
    await rfiles.save(project, 'wf.uiconfig.json', new Blob([JSON.stringify(saved, null, 2)], { type: 'application/json' }));
  }

  // Per-project values that must never leave this browser (e.g. the APK signing key, or options a
  // project's own files must not be able to set), as one JSON
  // object in IndexedDB. Exposed as state.settings.popt.browserOnly on the host only.
  async browserOnly(project, value) {
    let key = `webfoundry:projects:browserOnly:${project.split(':')[1]}`;
    if (value === undefined) return JSON.parse((await lf.getItem(key)) || '{}');
    await lf.setItem(key, JSON.stringify(value));
  }

  async mv(project, newName) {
    let [name, uuid] = project.split(':');
    if (state.projects.list.find(x => x.split(':')[0] === newName)) throw new Error(`Project already exists: ${newName}`);
    if (this.storage(project) === 'cfs') await post('companion.rpc', 'files:mv', { path: name, newPath: newName });
    localStorage.setItem(`webfoundry:projects:link:${newName}`, uuid);
    localStorage.removeItem(`webfoundry:projects:link:${name}`);
  }

  async rm(project) {
    let [name, uuid] = project.split(':');
    let storage = this.storage(project);
    switch (storage) {
      case 'local': {
        if (state.projects.list.filter(x => x.split(':')[1] === uuid).length <= 1) {
          await Promise.all((await rfiles.list(project)).map(async x => await rfiles.rm(project, x)));
          await rfiles.rmGit(project);
        }
        break;
      }
      case 'cfs': await post('companion.rpc', 'files:rm', { path: name }); break;
      default: throw new Error(`Unknown project storage: ${storage}`);
    }
    if (state.projects.list.filter(x => x.split(':')[1] === uuid).length <= 1) await lf.removeItem(`webfoundry:projects:browserOnly:${uuid}`);
    localStorage.removeItem(`webfoundry:projects:link:${name}`);
    localStorage.removeItem(`webfoundry:projects:storage:${uuid}`);
  }
}

let rprojects = window.rprojects = new ProjectsRepository();
export default rprojects;
