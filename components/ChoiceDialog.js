// A confirmation with custom buttons: props { title, message, choices: [{ value, label, tone }] }, where
// tone is 'primary', 'danger' or omitted. Resolves to the chosen value, or '' if dismissed.
class ChoiceDialog {
  constructor(props) { this.props = props }

  tone = c => c.tone === 'danger' ? 'bg-[#b2000f] hover:bg-[#d90012]' : c.tone === 'primary' ? 'bg-[#0071b2] hover:bg-[#008ad9]' : 'bg-[#121d2b] hover:bg-[#1a2a40]';

  choose = (ev, value) => {
    ev.preventDefault();
    ev.target.closest('dialog').close(value);
  };
}

export default ChoiceDialog;
