// Stands in for generated code that floods the parent with output.
const chunk = 'x'.repeat(64 * 1024)
for (let index = 0; index < 64; index += 1) {
  process.stdout.write(chunk)
}
