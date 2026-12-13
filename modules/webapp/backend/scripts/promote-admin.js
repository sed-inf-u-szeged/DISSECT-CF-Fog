const mongodb = require('../services/mongodb-service');

async function promoteAdmin() {
  const email = process.argv[2];
  if (!email) {
    console.error('Usage: node promote-admin.js <user-email>');
    process.exit(1);
  }

  try {
    const users = await mongodb.getAllUsers();
    const userToPromote = users.find(u => u.email === email);

    if (!userToPromote) {
      console.error(`User with email ${email} not found.`);
      process.exit(1);
    }

    await mongodb.updateUserRole(userToPromote._id, 'admin');
    console.log(`Successfully promoted ${email} to admin role.`);
    process.exit(0);
  } catch (err) {
    console.error('Error promoting user:', err);
    process.exit(1);
  }
}

promoteAdmin();
