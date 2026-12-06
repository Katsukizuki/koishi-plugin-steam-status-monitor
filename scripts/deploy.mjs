/** 上传本地打包产物；不执行远端安装或重启。用法：npm run deploy -- user@host:/path */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

const target = process.argv[2]
if (!target) {
  console.error('Usage: npm run deploy -- user@host:/remote/plugin/directory')
  process.exit(2)
}
const root = resolve(import.meta.dirname, '..')
const tarball = join(root, 'dist', 'chatluna-plugin-steam-status-monitor.tgz')
if (!existsSync(tarball)) {
  console.error('Package not found. Run npm run pack first.')
  process.exit(1)
}
const result = spawnSync('scp', [tarball, target], { cwd: root, stdio: 'inherit' })
if (result.error) throw result.error
process.exit(result.status ?? 1)
