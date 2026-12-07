class CreateProjectDialog {
  name = '';

  get taken() {
    return state.projects.list.some(x => x.split(':')[0] === this.name.trim());
  }

  get valid() {
    return this.name.trim() && !this.taken;
  }

  onKeyDown = ev => {
    if (ev.key !== 'Enter' || ev.target.tagName !== 'INPUT') return;
    ev.preventDefault();
    if (this.valid) ev.target.closest('form').querySelector('[value="ok"]').click();
  };

  onSubmit = ev => {
    ev.preventDefault();
    let dialog = this.root.parentElement;
    if (ev.submitter.value === 'ok') dialog.returnDetail = [{ name: this.name.trim() }];
    dialog.close(ev.submitter.value);
  };
}

export default CreateProjectDialog;
