# Webfoundry

**Make software your way.** The visual IDE for Tailwind & JavaScript.

Know Tailwind? Build sites and landing pages visually. Know JavaScript? Add controllers, reactive state, and native app exports. Work with your coding agents on the same real HTML and JS.

**[Open the editor →](https://www.webfoundry.app/editor.html)** No sign-up · Tailwind-first · Real HTML + JavaScript

---

## One IDE, two ways to start

If you already know Tailwind, you can build a polished static site today. If you know JavaScript, you can build a complete reactive application. The visual editor helps with both, and coding agents fit into either workflow.

- **If you know Tailwind: design and publish websites.** Build landing pages, portfolios, and static sites with a canvas and familiar utility classes.
- **If you know JavaScript: build and export full apps.** Bring pages to life with state, controllers, and actions, then package supported apps natively.

### See it. Style it.

Work directly on real HTML. Use Tailwind classes or quick visual controls for fonts, spacing, colors, and more.

### JavaScript, for real.

Add JavaScript controllers, shared state, actions, and bindings. Build apps, not just pages.

```js
// controllers/Counter.js
export default class Counter {
  state = { count: 0 };

  actions = {
    increment: () => this.state.count++,
  };
}
```

```html
<button wf-onclick="post('counter.increment')">{{state.counter.count}}</button>
```

### Bring your own agents.

Your coding agents can edit JavaScript and use transactional HTML tools (the `wf` CLI) that preserve visual editability. See [AGENTS.md](AGENTS.md).

There's no separate no-code layer: your canvas, Tailwind classes, JavaScript, and agents share the same project.

## Real-time collaboration

Real-time P2P editing with people and coding agents on the same project. Each participant can focus on their own work while changes stay in sync.

- **Invite with a link.** Guests join from a link, with no account or install. The project stays on the host's machine: guests open its pages, manage its files, and even follow its read-only terminal through the host.
- **P2P by design.** Live collaboration in the visual editor and code editor, with changes flowing between peers. No servers involved besides initial WebRTC signaling.
- **Transactions & undo.** Validated HTML transactions and undo make structural changes reversible and safe to iterate on.

## Your source code stays readable

Your project is HTML files with Tailwind classes and JavaScript controller classes, not a hidden visual-only format. The canvas edits that source, controllers drive app behavior, and agents use the same structured HTML operations. You can open any file in another editor, commit it to Git, and keep building outside the IDE. The pages are written in Webfoundry's own framework (`{{…}}` bindings, `wf-*` attributes, `post()` and controllers), so code you've already built keeps following those conventions. The runtime ships inside every project, so it runs on any static host.

```html
<!-- pages/index.html: the source of truth -->
<section class="grid gap-6">
  <h2>Hey, {{state.app.user}}!</h2>
  <div wf-map="item of state.app.items">
    <span>{{item.title}}</span>
  </div>
</section>
```

- **Real JS, real state.** Controllers, global state, actions, and declarative bindings.
- **Agent-readable structure.** Structured HTML operations preserve visual editing and validation.
- **Local-first workflow.** Run locally, then deploy to the web with built-in Netlify publishing.
- **Built with itself.** The editor itself runs on the application model it teaches.

## Make it here. Run it natively.

When your project grows into an app, package supported Webfoundry projects with [Nasty](https://nasty-engine.netlify.app/), our JavaScript-first native renderer: native windows, familiar DOM APIs, and no embedded browser required.

Targets: **Linux** and **Android** (Windows coming soon).

> Native export is an early alpha. Nasty covers only part of the web platform, so most projects don't render correctly in it yet, and the system themes (Adwaita, Kendo UI, Beer) are new. Try it as a preview of where Webfoundry is going.

## Built to build real things

### Webfoundry, built in Webfoundry

Most site builders are made with something else. This repository is a Webfoundry project: its pages, dialogs, and controllers are edited in Webfoundry's own visual editor, with the same bindings, components, and `wf` CLI you get. Every feature has to be good enough to build the tool itself.

### The power of Nasty

Nasty is the engine behind Webfoundry's native export. These two apps are written for it directly (not in Webfoundry, yet):

- **Vitrola**: a video jukebox with playlists, a 3D cover carousel, and a Grok assistant. [Linux AppImage](https://github.com/guiprav2/nasty/releases/download/demos/Vitrola-x86_64.AppImage) · [Android APK](https://github.com/guiprav2/nasty/releases/download/demos/Vitrola-arm64.apk) · [Source](https://github.com/guiprav2/nasty/tree/master/node/examples/vitrola)
- **Treva**: point it at a folder and browse every image inside in a GPU-rendered gallery and full-size viewer. [Linux AppImage](https://github.com/guiprav2/nasty/releases/download/demos/Treva-x86_64.AppImage) · [Source](https://github.com/guiprav2/nasty/tree/master/node/examples/treva)

## FAQ

**Who is Webfoundry for? Do I need to code?**
Webfoundry is a visual IDE for web developers, not a no-code replacement for learning web basics. Tailwind knowledge is enough to build static websites and landing pages. JavaScript lets you build stateful apps, work with controllers, and export supported projects natively.

**Can I style visually without memorizing every Tailwind class?**
Yes. Use the styling toolbar for common choices such as typography and colors, or type Tailwind classes directly when that's faster. Webfoundry adds useful visual controls without pretending to be a full no-code CSS designer.

**Can I use my own AI coding agent?**
Yes. It can work with ordinary JavaScript files and use Webfoundry's HTML tools for structural edits. Those operations are validated, transactional, and remain editable on the canvas. Webfoundry's built-in agent uses your own OpenAI or xAI API key.

**What about collaboration?**
Real-time peer-to-peer collaboration brings people and agents together on the same project. Participants can work independently, with structured changes synced across the session.

**Can my app run outside the browser?**
Yes. Supported JavaScript applications can be packaged with Nasty, a native renderer rather than a browser wrapper. Webfoundry also builds ordinary web projects you can publish and host yourself.

**Do I need an account to try the editor?**
No. [Open the editor](https://www.webfoundry.app/editor.html) and start editing right away.

**What does the site collect?**
webfoundry.app uses Microsoft Clarity, which records sessions (clicks, scrolling, and what's on screen, including the editor and the projects you open) so we can see how Webfoundry is used. Microsoft processes these recordings. We plan to remove it once Webfoundry is established. Apart from those recordings, your projects are stored only in your browser, or on your own disk when you use the Webfoundry Companion, unless you choose to share or publish them. API keys you enter stay in your browser, are masked in recordings, and are sent only to the AI provider they belong to.

## Related projects

- [Dominant](https://github.com/guiprav2/dominant)
- [Nasty](https://github.com/guiprav2/nasty)
- [KittyGPT](https://github.com/guiprav2/kittygpt)

---

Webfoundry is a Vessel Software project. Made for people who like making things.
