// Shown when turning Companion FS off and some files on disk wouldn't be copied into browser storage
// (props.leftOut from the Companion's files:leftOut). Resolves to 'keep', 'delete' or 'no'.
class CfsLeftOutDialog {
  constructor(props) { this.props = props }

  label = x => x.path.endsWith('/') ? `${x.path} (${x.files === 0 ? 'empty' : x.files === 1 ? '1 file' : `${x.files} files`})` : x.path;
}

export default CfsLeftOutDialog;
