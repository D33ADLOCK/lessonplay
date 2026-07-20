// Reports exactly what crossed the sandbox boundary: the declared payload and
// the environment the execution was given. Used to prove no host secrets leak in.
process.stdout.write(
  JSON.stringify({
    argv: process.argv.slice(2),
    envKeys: Object.keys(process.env).sort(),
    cwd: process.cwd(),
  }),
)
