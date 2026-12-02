import { hashPassword } from './auth.mjs'

// Пароль читается из stdin, чтобы не попадать в history/shell. Пример:
//   printf '%s' 'длинный-пароль' | node src/hash-password.mjs
// Результат: scrypt$... — положить в MONITOR_AUTH_PASSWORD_SCRYPT (файл 0600).
const fromArgv = process.argv[2]
if (fromArgv) {
  console.error('Не передавайте пароль аргументом: он останется в history. Используйте stdin.')
  process.exit(2)
}
const password = await new Promise((resolve, reject) => {
  let data = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => { data += chunk })
  process.stdin.on('end', () => resolve(data.replace(/\r?\n$/, '')))
  process.stdin.on('error', reject)
})
if (!password || password.length < 12) {
  console.error('Пароль должен быть не короче 12 символов.')
  process.exit(2)
}
process.stdout.write(hashPassword(password) + '\n')
