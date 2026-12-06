// 清理构建与测试产物。用法：node scripts/clean.mjs
import { rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

for (const dir of ['lib', '.tmp', 'test-output']) {
  await rm(resolve(root, dir), { recursive: true, force: true })
  console.log(`removed ${dir}`)
}
