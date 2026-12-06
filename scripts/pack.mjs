/** 本地打包：先构建，再生成 dist/*.tgz；不执行 publish。 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const dist = join(root, 'dist')
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'

function run(args) {
  const npmCli = process.env.npm_execpath
  const result = npmCli
    ? spawnSync(process.execPath, [npmCli, ...args], { cwd: root, stdio: 'inherit' })
    : spawnSync(npm, args, { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}

run(['run', 'build'])
rmSync(dist, { recursive: true, force: true })
mkdirSync(dist, { recursive: true })
run(['pack', '--ignore-scripts', '--pack-destination', dist])
const tarball = readdirSync(dist).find((name) => name.endsWith('.tgz'))
if (!tarball) throw new Error('npm pack did not produce a tarball')
const packageName = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).name
renameSync(join(dist, tarball), join(dist, `${packageName}.tgz`))
console.log(`Package ready: ${join(dist, `${packageName}.tgz`)}`)
