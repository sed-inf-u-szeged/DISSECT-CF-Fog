const nodemailer = require('nodemailer');
const config = require('../config/gen-config');
const mongodb = require('mongodb');
const { findUserByReference } = require('./mongo-identity');

// Basic SMTP transport configured to talk to the postfix service in docker-compose
const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST || 'postfix',
  port: Number(process.env.SMTP_PORT) || 587,
  secure: false
});

/**
 * Very small templating helper that replaces {{placeholder}} with values from the map.
 * No logic, only straight string substitution.
 */
function renderTemplate(template, values) {
  if (!template || typeof template !== 'string') {
    return '';
  }
  return template.replace(/{{\s*([a-zA-Z0-9_]+)\s*}}/g, (match, key) => {
    if (Object.prototype.hasOwnProperty.call(values, key)) {
      const value = values[key];
      return value === undefined || value === null ? '' : String(value);
    }
    return match;
  });
}

/**
 * Loads or initializes the email settings document from admin_configurations.
 * Shape:
 * {
 *   _id: "email_settings",
 *   enabled: boolean,
 *   subjectTemplate: string,
 *   bodyHtmlTemplate: string
 * }
 */
async function getOrCreateEmailSettings(mongoClient) {
  const db = mongoClient.db(config.databaseName);
  const coll = db.collection(config.configurationAdminCollectionName);

  let settings = await coll.findOne({ _id: 'email_settings' });
  if (!settings) {
    settings = {
      _id: 'email_settings',
      enabled: false,
      subjectTemplate: 'Simulation {{jobStatus}} for {{userEmail}}',
      bodyHtmlTemplate:
        '<p>Hello {{userEmail}},</p>' +
        '<p>Your simulation job (ID: {{jobId}}) has finished with status <strong>{{jobStatus}}</strong>.</p>' +
        '<p>Nickname: {{jobNickname}}<br>' +
        'Runtime: {{jobRuntime}} seconds<br>' +
        'Remaining runs: {{remainingQuotaRuns}} / {{maxSimulations}}<br>' +
        'Remaining runtime: {{remainingQuotaRuntimeSeconds}} / {{maxRuntime}} seconds</p>' +
        '<p>Regards,<br>{{appName}}</p>'
    };
    await coll.insertOne(settings);
  }
  return settings;
}

/**
 * Public helper used by routes to get current email settings without creating defaults.
 */
async function getEmailSettings() {
  const client = await mongodb.MongoClient(config.connectionString, { useUnifiedTopology: true }).connect();
  try {
    const db = client.db(config.databaseName);
    const coll = db.collection(config.configurationAdminCollectionName);
    const settings = await coll.findOne({ _id: 'email_settings' });
    if (settings) {
      return settings;
    }
    // Mirror the defaults used in getOrCreateEmailSettings but do not persist automatically here
    return {
      _id: 'email_settings',
      enabled: false,
      subjectTemplate: 'Simulation {{jobStatus}} for {{userEmail}}',
      bodyHtmlTemplate:
        '<p>Hello {{userEmail}},</p>' +
        '<p>Your simulation job (ID: {{jobId}}) has finished with status <strong>{{jobStatus}}</strong>.</p>' +
        '<p>Nickname: {{jobNickname}}<br>' +
        'Runtime: {{jobRuntime}} seconds<br>' +
        'Remaining runs: {{remainingQuotaRuns}} / {{maxSimulations}}<br>' +
        'Remaining runtime: {{remainingQuotaRuntimeSeconds}} / {{maxRuntime}} seconds</p>' +
        '<p>Regards,<br>{{appName}}</p>'
    };
  } finally {
    await client.close();
  }
}

/**
 * Updates email settings document.
 */
async function updateEmailSettings(partialSettings) {
  const client = await mongodb.MongoClient(config.connectionString, { useUnifiedTopology: true }).connect();
  try {
    const db = client.db(config.databaseName);
    const coll = db.collection(config.configurationAdminCollectionName);
    const update = {
      $set: Object.assign({}, partialSettings)
    };
    await coll.updateOne({ _id: 'email_settings' }, update, { upsert: true });
    return await coll.findOne({ _id: 'email_settings' });
  } finally {
    await client.close();
  }
}

/**
 * Sends a single job notification email.
 */
async function sendJobNotification({ to, subject, html }) {
  if (!to) {
    return;
  }
  await transporter.sendMail({
    from: process.env.MAIL_FROM || 'no-reply@dissect.local',
    to,
    subject,
    html
  });
}

/**
 * Polls simulator_jobs and sends notifications for finished jobs that have not been notified yet.
 * Should be called on an interval from server.js.
 */
async function processPendingJobNotifications() {
  const client = await mongodb.MongoClient(config.connectionString, { useUnifiedTopology: true }).connect();
  try {
    const db = client.db(config.databaseName);
    const jobsColl = db.collection(config.simulationCollectionName);
    const usersColl = db.collection(config.userCollectionName);

    const emailSettings = await getOrCreateEmailSettings(client);
    if (!emailSettings.enabled) {
      return;
    }

    // A successful job can become visible before its user counters are updated.
    // Legacy DONE rows without a receipt are not assumed to be accounted for.
    const cursor = jobsColl.find({
      $or: [
        { simulatorJobStatus: 'DONE', quotaAccountedAt: { $type: 'date' } },
        { simulatorJobStatus: 'FAILED' }
      ],
      notificationSentAt: { $exists: false }
    }).limit(20);

    while (await cursor.hasNext()) {
      const job = await cursor.next();
      if (!job) {
        break;
      }

      const user = await findUserByReference(usersColl, job.user);
      if (!user || !user.email) {
        continue;
      }

      const simulationsRun = user.simulationsRun || 0;
      const maxSimulations = user.maxSimulations || 0;
      const totalRuntime = user.totalRuntime || 0;
      const maxRuntime = user.maxRuntime || 0;

      const remainingQuotaRuns = maxSimulations > 0 ? Math.max(maxSimulations - simulationsRun, 0) : 0;
      const remainingQuotaRuntimeSeconds = maxRuntime > 0 ? Math.max(maxRuntime - totalRuntime, 0) : 0;

      const runtimeFromResult =
        job.simulatorJobResult && typeof job.simulatorJobResult.runtime === 'number'
          ? job.simulatorJobResult.runtime
          : undefined;

      const placeholders = {
        userEmail: user.email,
        simulationsRun,
        maxSimulations,
        totalRuntime,
        maxRuntime,
        resetPeriod: user.resetPeriod,
        remainingQuotaRuns,
        remainingQuotaRuntimeSeconds,
        jobId: job._id ? job._id.toString() : '',
        jobStatus: job.simulatorJobStatus,
        jobNickname: job.nickname || '',
        jobCreatedDate: job.createdDate || '',
        jobRuntime: runtimeFromResult !== undefined ? runtimeFromResult : '',
        jobErrorMessage: job.simulatorJobResult && job.simulatorJobResult.errorMessage
          ? job.simulatorJobResult.errorMessage
          : '',
        appName: 'DISSECT-CF-Fog'
      };

      const subject = renderTemplate(emailSettings.subjectTemplate, placeholders);
      const html = renderTemplate(emailSettings.bodyHtmlTemplate, placeholders);

      try {
        await sendJobNotification({ to: user.email, subject, html });
        await jobsColl.updateOne(
          { _id: job._id },
          { $set: { notificationSentAt: new Date() } }
        );
      } catch (e) {
        console.error('email-service: failed to send job notification', e);
      }
    }
  } finally {
    await client.close();
  }
}

const PLACEHOLDERS = [
  { key: 'userEmail', description: 'User email address' },
  { key: 'remainingQuotaRuns', description: 'Remaining job submissions in the current period' },
  { key: 'remainingQuotaRuntimeSeconds', description: 'Remaining runtime in seconds in the current period' },
  { key: 'simulationsRun', description: 'Total simulations run in the current period' },
  { key: 'maxSimulations', description: 'Maximum simulations allowed per period' },
  { key: 'totalRuntime', description: 'Total runtime used in the current period (seconds)' },
  { key: 'maxRuntime', description: 'Maximum runtime allowed per period (seconds)' },
  { key: 'resetPeriod', description: 'Period length in days before quotas reset' },
  { key: 'jobId', description: 'ID of the job' },
  { key: 'jobStatus', description: 'Status of the job (DONE/FAILED)' },
  { key: 'jobNickname', description: 'Optional nickname of the job' },
  { key: 'jobCreatedDate', description: 'Created date of the job' },
  { key: 'jobRuntime', description: 'Runtime of the job in seconds' },
  { key: 'jobErrorMessage', description: 'Error message if the job failed' },
  { key: 'appName', description: 'Application name' }
];

module.exports = {
  renderTemplate,
  getEmailSettings,
  updateEmailSettings,
  sendJobNotification,
  processPendingJobNotifications,
  PLACEHOLDERS
};
