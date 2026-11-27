// Confirms replacing the project's APK signing key (Regenerate / Import APK Key), with a button to
// download the current key first. Resolves to 'yes' (props.confirm) or 'no'.
class ApkKeyDialog {
  constructor(props) { this.props = props; this.backedUp = false }

  backup = async ev => {
    ev.preventDefault();
    await post('settings.exportApkKey');
    this.backedUp = true;
    d.update();
  };
}

export default ApkKeyDialog;
