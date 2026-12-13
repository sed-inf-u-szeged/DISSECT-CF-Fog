const mongodb = require('../services/mongodb-service');

async function promoteAdmin() {
  const email = (process.argv[2] || '').trim();
  if (!email) {
    console.error('Usage: node promote-admin.js <user-email>');
    process.exit(1);
  }

  try {
    const userToPromote = await mongodb.getUser({ email });

    if (!userToPromote) {
      console.error(`User with email ${email} not found.`);
      process.exit(1);
    }

    const result = await mongodb.updateUserRole(userToPromote._id, 'admin');
    if (!result || result.matchedCount !== 1) {
      throw new Error('User no longer exists.');
    }
    console.log(`Successfully promoted ${email} to admin role.`);
    process.exit(0);
  } catch (err) {
    console.error('Error promoting user:', err);
    process.exit(1);
  }
}

promoteAdmin();
