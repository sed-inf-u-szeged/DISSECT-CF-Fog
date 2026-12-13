const readline = require('readline');
const bcrypt = require('bcryptjs');
const mongodb = require('../services/mongodb-service');

function ask(rl, prompt) {
  return new Promise((resolve) => {
    rl.question(prompt, (answer) => resolve(answer));
  });
}

async function main() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const email = (await ask(rl, 'Email: ')).trim();
    if (!email) {
      console.error('Email is required.');
      process.exit(1);
    }
    const existing = await mongodb.getUser({ email });
    if (existing) {
      console.error(`A user with email "${email}" already exists.`);
      process.exit(1);
    }
    const password = await ask(rl, 'Password: ');
    if (!password || password.length < 4) {
      console.error('Password must be at least 4 characters.');
      process.exit(1);
    }
    const university = (await ask(rl, 'University (optional, press Enter to skip): ')).trim();

    await mongodb.addUser({
      email,
      password: bcrypt.hashSync(password, 8),
      university: university || '',
      role: 'admin'
    });
    console.log(`Admin user "${email}" was created successfully.`);
    process.exit(0);
  } catch (err) {
    console.error('Error:', err.message || err);
    process.exit(1);
  } finally {
    rl.close();
  }
}

main();
