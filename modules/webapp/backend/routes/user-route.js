const authJwt = require("../middleware/auth-jwt");
const authRole = require("../middleware/auth-role");
const express = require('express');
const router = express.Router({ caseSensitive: true });
const { isEmpty } = require('lodash');
const bcrypt = require("bcryptjs");
const mongodb = require('../services/mongodb-service');
const {response} = require("express");

const userSortFields = new Set([
  'email', 'university', 'simulationsRun', 'maxSimulations', 'totalRuntime',
  'maxRuntime', 'resetPeriod', 'lastReset', 'role'
]);

function positiveInteger(value, fallback, maximum) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number <= maximum ? number : null;
}

// List one admin-visible page; search and sort apply before pagination.
router.get("/", [authJwt.verifyToken, authRole.isAdmin], async (req, res) => {
  const { search = '', sort = 'email', direction = 'asc' } = req.query;
  const page = positiveInteger(req.query.page, 1, Number.MAX_SAFE_INTEGER);
  const pageSize = positiveInteger(req.query.pageSize, 10, 100);
  if (!page || !pageSize || typeof search !== 'string' || search.length > 100 ||
      !userSortFields.has(sort) || (direction !== 'asc' && direction !== 'desc')) {
    return res.status(400).send({ message: 'Invalid user list parameters.' });
  }

  try {
    const result = await mongodb.getUsersPage({ page, pageSize, search: search.trim(), sort, direction });
    return res.status(200).json(result);
  } catch (e) {
    console.error('Failed to list users', e);
    return res.status(500).send({ message: 'Failed to load users.' });
  }
});

// Create a user (admin only)
router.post("/", [authJwt.verifyToken, authRole.isAdmin], async (req, res) => {
  const email = req.body && req.body.email ? String(req.body.email).trim().toLowerCase() : '';
  const password = req.body && req.body.password ? String(req.body.password) : '';
  const role = req.body && req.body.role === 'admin' ? 'admin' : 'user';

  if (!email || !password) {
    return res.status(400).send({ message: 'Email and password are required.' });
  }

  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(email)) {
    return res.status(400).send({ message: 'Invalid email format.' });
  }

  if (password.length < 6) {
    return res.status(400).send({ message: 'Password must be at least 6 characters long.' });
  }

  try {
    const existing = await mongodb.getUser({ email });
    if (existing) {
      return res.status(400).send({ message: 'Failed, e-mail is already in use!' });
    }

    await mongodb.addUser({
      email,
      password: bcrypt.hashSync(password, 8),
      role
    });

    return res.status(201).send({ message: 'User created successfully.' });
  } catch (e) {
    return res.status(500).send({ message: e.message });
  }
});

/**
 * Returns the currently authenticated user's profile (without password).
 */
router.get("/me", [authJwt.verifyToken], async (req, res) => {
  try {
    const user = await mongodb.getUserById(req.userId);
    if (!user) {
      return res.status(404).send({ message: 'User not found' });
    }
    const { password, ...safe } = typeof user.toObject === 'function' ? user.toObject() : user;
    return res.status(200).send(safe);
  } catch (e) {
    return res.status(500).send({ message: e.message });
  }
});

// Keep the last-admin check and write together across PUT and DELETE requests
// handled by this backend process.
let pendingAdminMutation = Promise.resolve();
function serializeAdminMutation(handler) {
  return (req, res, next) => {
    const mutation = pendingAdminMutation.then(async () => {
      // Recheck the caller when its turn starts; an earlier mutation may demote it.
      let result;
      await authRole.isAdmin(req, res, () => {
        result = handler(req, res);
      });
      return result;
    });
    pendingAdminMutation = mutation.catch(() => {});
    return mutation.catch(next);
  };
}

// Update a user's fields (admin only)
router.put("/:id", authJwt.verifyToken, serializeAdminMutation(async (req, res) => {
  if (isEmpty(req.params.id)) {
    return res.status(400).send({ message: 'Bad request!' });
  }

  const role = req.body?.role;
  if (role !== undefined && role !== 'user' && role !== 'admin') {
    return res.status(400).send({ message: 'Invalid user role.' });
  }

  try {
    if (role === 'user') {
      const target = await mongodb.getUserById(req.params.id);
      if (!target) {
        return res.status(404).send({ message: 'User not found' });
      }
      if (target.role === 'admin') {
        const users = await mongodb.getAllUsers();
        if (users.filter((user) => user.role === 'admin').length <= 1) {
          return res.status(400).send({ message: 'Cannot demote the last administrator.' });
        }
      }
    }

    const result = await mongodb.updateUser(req.params.id, req.body);
    if (!result || result.matchedCount !== 1) {
      return res.status(404).send({ message: 'User not found' });
    }
    return res.status(200).send({ message: 'User updated' });
  } catch (e) {
    return res.status(500).send({ message: e.message });
  }
}));

// Delete a user (admin only)
router.delete("/:id", authJwt.verifyToken, serializeAdminMutation(async (req, res) => {
  if (isEmpty(req.params.id)) {
    return res.status(400).send({ message: 'Bad request!' });
  }

  const targetId = req.params.id.toString();
  const requesterId = req.userId != null ? req.userId.toString() : '';
  if (targetId === requesterId) {
    return res.status(400).send({ message: 'You cannot delete your own account.' });
  }

  try {
    const users = await mongodb.getAllUsers();
    const target = users.find((u) => u._id && u._id.toString() === targetId);
    if (!target) {
      return res.status(404).send({ message: 'User not found' });
    }
    const adminCount = users.filter((u) => u.role === 'admin').length;
    if (target.role === 'admin' && adminCount <= 1) {
      return res.status(400).send({ message: 'Cannot delete the last administrator.' });
    }

    const result = await mongodb.deleteUser(target._id);
    if (!result || result.deletedCount === 0) {
      return res.status(404).send({ message: 'User not found' });
    }
    return res.status(200).send({ message: 'User deleted' });
  } catch (e) {
    return res.status(500).send({ message: e.message });
  }
}));

/**
 * Sends back the list of the configurations of the given user.
 */
router.post("/configuration/list", [authJwt.verifyToken], async (req, res, next) => {
  if (isEmpty(req.body.id)) {
    return res.status(404).send({message: 'Bad request!'})
  }

  await await mongodb.getConfigurationsByUserId(req.body.id).then(details => {
    return res.status(200).json(details);
  })
});

// it returns the configuration results with the given id
router.post("/configuration", [authJwt.verifyToken], (req, res, next) => {
  return sendConfig(req,res);
});

// returns the XML file containing the applications' settings used by the simulator
router.post("/configurations/download/appliances", [authJwt.verifyToken], (req, res, next) => {
  return sendFileMongo(req,res);
});

// returns the XML file containing the devices' settings used by the simulator
router.post("/configurations/download/devices", [authJwt.verifyToken], (req, res, next) => {
  return sendFileMongo(req,res);
});

// returns the XML file containing the instances' settings used by the simulator
router.post("/configurations/download/instances", [authJwt.verifyToken], (req, res, next) => {
  return sendFileMongo(req,res);
});

// returns the HTML file visualising the task scheduling of the simulator for the given job
router.post("/configurations/download/timeline", [authJwt.verifyToken], (req, res, next) => {
  return sendFileMongo(req,res);
});

// returns the HTML file visualising the energy consumptions of the devices for the given job
router.post("/configurations/download/devicesenergy", [authJwt.verifyToken], (req, res, next) => {
  return sendFileMongo(req,res);
});

// returns the HTML file visualising the energy consumptions of the fog and cloud nodes for the given job
router.post("/configurations/download/nodesenergy", [authJwt.verifyToken], (req, res, next) => {
  return sendFileMongo(req,res);
});


/**
 * Send back the given file as a string
 * @param req The received request
 * @param res The returned response
 * @return {Promise<void>}
 */
async function sendFileMongo(req, res) {
  if (isEmpty(req.body._id)) {
    return res.status(404).send({ message: 'Bad request!' })
  }
  await mongodb.getFileById(req.body._id).then(file => {
    console.log(response);
    return res.send(file.toString());
  })
}

/**
 * Send back the config of the requested id
 * @param req The received request
 * @param res The returned response
 * @return {Promise<*>}
 */
async function sendConfig(req,res){
  const config = await mongodb.getConfigurationById(req.body._id);

  const jobs = [];
  for (const job of config.jobs) {
    jobs.push(await mongodb.getSimulationById(job._id));
  }

  config.jobs = jobs;

  return res.status(201).json({config: config, err: null});
}

module.exports = router;