const mongodb = require('../services/mongodb-service');

/**
 * Ensures that the currently authenticated user has admin role.
 * Requires that auth-jwt.verifyToken has already populated req.userId.
 */
async function isAdmin(req, res, next) {
  try {
    if (!req.userId) {
      return res.status(401).send({ message: 'Unauthorized!' });
    }

    const user = await mongodb.getUserById(req.userId);
    if (!user || user.role !== 'admin') {
      return res.status(403).send({ message: 'Require Admin Role!' });
    }

    next();
  } catch (e) {
    return res.status(500).send({ message: e.message });
  }
}

module.exports = {
  isAdmin
};
