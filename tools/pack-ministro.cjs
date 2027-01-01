const fs = require('node:fs');
const { pipeline } = require('node:stream/promises');
const { ZipFile } = require('yazl');
const zip = new ZipFile();
const temp = 'ministro.zip.tmp';
for (const name of fs.readdirSync('ministro-src', { recursive: true }).sort()) {
  const file = 'ministro-src/' + name;
  if (fs.statSync(file).isFile()) zip.addFile(file, name.replaceAll('\\', '/'));
}
pipeline(zip.outputStream, fs.createWriteStream(temp))
  .then(() => fs.renameSync(temp, 'ministro.zip'))
  .catch(err => { console.error(err); process.exitCode = 1; });
zip.end();
