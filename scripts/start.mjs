// Runs the worker and the API together for local use
import { spawn } from 'node:child_process'

const children = ['worker', 'api'].map((name) =>
  spawn(process.execPath, ['--import', 'tsx', `apps/${name}/src/index.ts`], { stdio: 'inherit' }))

const stop = () => children.forEach((child) => child.kill('SIGTERM'))
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, stop)
for (const child of children) child.on('exit', (code) => { process.exitCode ||= code ?? 0; stop() })
