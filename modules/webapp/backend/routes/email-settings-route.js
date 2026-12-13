const express = require('express');
const router = express.Router({ caseSensitive: true });
const authJwt = require('../middleware/auth-jwt');
const authRole = require('../middleware/auth-role');
const { getEmailSettings, updateEmailSettings, PLACEHOLDERS } = require('../services/email-service');

// Get current email settings and available placeholders (admin only)
router.get('/', [authJwt.verifyToken, authRole.isAdmin], async (req, res) => {
  try {
    const settings = await getEmailSettings();
    return res.status(200).json({
      settings,
      placeholders: PLACEHOLDERS
    });
  } catch (e) {
    console.error('email-settings-route: GET / error', e);
    return res.status(500).json({ message: e.message });
  }
});

// Update email settings (admin only)
router.put('/', [authJwt.verifyToken, authRole.isAdmin], async (req, res) => {
  try {
    const body = req.body || {};
    const update = {};

    if (typeof body.enabled === 'boolean') {
      update.enabled = body.enabled;
    }
    if (typeof body.subjectTemplate === 'string') {
      update.subjectTemplate = body.subjectTemplate;
    }
    if (typeof body.bodyHtmlTemplate === 'string') {
      update.bodyHtmlTemplate = body.bodyHtmlTemplate;
    }

    const updated = await updateEmailSettings(update);
    return res.status(200).json(updated);
  } catch (e) {
    console.error('email-settings-route: PUT / error', e);
    return res.status(500).json({ message: e.message });
  }
});

module.exports = router;
