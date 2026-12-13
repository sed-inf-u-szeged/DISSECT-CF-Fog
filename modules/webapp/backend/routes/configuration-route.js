const express = require('express');
const authJwt = require("..//middleware/auth-jwt");
const authRole = require("..//middleware/auth-role");
const router = express.Router({caseSensitive:true});
const { isEmpty } = require('lodash');
const Parser = require("fast-xml-parser").j2xParser;
const xmlParserOptions = require('../config/xml-parser-options');
const mongodb = require('../services/mongodb-service');
const fs = require('fs');
const path = require('path');

/**
 * It parses the different config files (appliances, devices, instances) for the simulations to XML ones and saves them to MongoDB.
 * Then a configuration will be created in the MongoDB (among others) from the objects containing the IDs of the saved config files (for each simulation).
 * The newly created configuration will be returned with all of its simulations as an answer to the request.
 */
router.post('/', [authJwt.verifyToken], async (req, res) => {
  const jobs = [];
  const configs = [];
 

  for (let config of req.body) {
    configs.push(config.configuration);
  }

  try {
    await mongodb.assertUserCanQueueSimulation(req.userId, configs.length);
  } catch (quotaErr) {
    const code = quotaErr.statusCode || 500;
    return res.status(code).json({ message: quotaErr.message, code: quotaErr.code });
  }

  // Creates the simulator jobs one by one and adds their id to the jobs array
  for (let config of configs) {
    if (!checkConfigurationRequestBody(config)) {
      throw new Error('Bad request!');
    }

    let obj = await saveResourceFiles(config);

    let configFiles = {};
    configFiles["APPLIANCES_FILE"] = obj.appliancesId;
    configFiles["DEVICES_FILE"] = obj.devicesId;
    configFiles["INSTANCES_FILE"] = obj.instancesId;

    const resources = await mongodb.getResourceFiles();

    let counter = 0;
    for (const item of resources) {
      configFiles["IAAS_FILE" + counter] = item.fileId;
      counter += 1;
    }

    const job = await mongodb.addJob({
      user: req.userId,
      simulatorJobStatus: "QUEUED",
      configFiles: configFiles,
      createdDate: new Date().toISOString()
    })

    jobs.push(job.insertedId);

    // log that a new job was queued
    await mongodb.addJobLog({
      userId: req.userId,
      jobId: job.insertedId,
      eventType: 'QUEUED',
      source: 'configuration',
      meta: {
        configFiles
      }
    });
  }

  const new_config_id = await mongodb.addConfiguration({
    user: req.userId,
    time: new Date().toISOString(),
    jobs: jobs
  }).then(res => {
    return res.insertedId;
  });

  const config = await mongodb.getConfigurationById(new_config_id);

  // high-level configuration created event
  await mongodb.addJobLog({
    userId: req.userId,
    eventType: 'CONFIG_CREATED',
    source: 'configuration',
    meta: {
      configurationId: new_config_id,
      jobs
    }
  });

  return res.status(201).json({config: config, err: null});
});

/**
 * gets the admin configuration xml file ids and the users own algorithm code from the frontend
 * It builds a job object with the additional data what the java simulator needs
 * 
 */
router.post('/ownAlgorithmConfiguration', [authJwt.verifyToken], async (req, res) => {
  try {
    await mongodb.assertUserCanQueueSimulation(req.userId, 1);
  } catch (quotaErr) {
    const code = quotaErr.statusCode || 500;
    return res.status(code).json({ message: quotaErr.message, code: quotaErr.code });
  }

  console.log(req.body.code)
  let configFiles = {};
  configFiles["APPLIANCES_FILE"] = req.body.ApplicationId;
  configFiles["DEVICES_FILE"] = req.body.DevicesId;
  configFiles["INSTANCES_FILE"] = req.body.InstancesId;

  const resources = await mongodb.getResourceFiles();

  let counter = 0;
  for (const item of resources) {
    configFiles["IAAS_FILE" + counter] = item.fileId;
    counter += 1;
  }

    const job = await mongodb.addJob({
      user: req.userId,
      simulatorJobStatus: "QUEUED",
      configFiles: configFiles,
      createdDate: new Date().toISOString(),
      deviceCode: req.body.deviceCode,
      isDeviceCodeCustom: req.body.isDeviceCodeCustom,
      applicationCode: req.body.applicationCode,
      isApplicationCodeCustom: req.body.isApplicationCodeCustom,
      adminConfigId: req.body.adminConfigId,
      nickname: req.body.nickname
  })

  const jobs = [];
  jobs.push(job.insertedId)

  await mongodb.addConfiguration({
    user: req.userId,
    time: new Date().toISOString(),
    jobs: jobs
  }).then(res => {
    return res.insertedId;
  });
  
  console.log(configFiles);

  // log that a custom algorithm job was queued
  await mongodb.addJobLog({
    userId: req.userId,
    jobId: job.insertedId,
    eventType: 'QUEUED',
    source: 'ownAlgorithmConfiguration',
    meta: {
      configFiles,
      adminConfigId: req.body.adminConfigId,
      nickname: req.body.nickname
    }
  });

  return res.status(201).json({ message: 'Simulation submitted successfully.' });
})

/**
 * List simulator jobs for the current user; admins see all jobs (summary only).
 */
router.get('/jobs', [authJwt.verifyToken], async (req, res) => {
  try {
    const user = await mongodb.getUserById(req.userId);
    const isAdmin = user && user.role === 'admin';
    const pageNum = parseInt(req.query.page, 10) || 1;
    const limitNum = parseInt(req.query.limit, 10) || 25;
    const result = await mongodb.listSimulatorJobsSummary(req.userId, isAdmin, {
      page: pageNum,
      limit: limitNum
    });
    return res.status(200).json(result);
  } catch (error) {
    return res.status(500).json({ err: error.message });
  }
});

/**
 * Cancel a queued job or request cancellation of a running job (owner or admin).
 */
router.post('/jobs/:jobId/cancel', [authJwt.verifyToken], async (req, res) => {
  try {
    const user = await mongodb.getUserById(req.userId);
    const isAdmin = user && user.role === 'admin';
    const out = await mongodb.cancelSimulatorJob(req.params.jobId, req.userId, isAdmin);
    if (!out.ok) {
      return res.status(out.statusCode).json({ message: out.message });
    }
    return res.status(200).json({ ok: true, outcome: out.outcome });
  } catch (error) {
    return res.status(500).json({ err: error.message });
  }
});

/**
 * Admin endpoint to list job logs with optional filters.
 */
router.get('/job-logs', [authJwt.verifyToken, authRole.isAdmin], async (req, res) => {
  try {
    const {
      userId,
      jobId,
      eventType,
      from,
      to,
      page,
      limit
    } = req.query;

    const filter = {};
    if (userId) {
      filter.userId = userId;
    }
    if (jobId) {
      filter.jobId = jobId;
    }
    if (eventType) {
      filter.eventType = eventType;
    }
    if (from || to) {
      filter.timestamp = {};
      if (from) {
        filter.timestamp.$gte = from;
      }
      if (to) {
        filter.timestamp.$lte = to;
      }
    }

    const pageNum = parseInt(page, 10) || 1;
    const limitNum = parseInt(limit, 10) || 50;

    const result = await mongodb.getJobLogs(filter, {
      page: pageNum,
      limit: limitNum
    });

    return res.status(200).json(result);
  } catch (error) {
    return res.status(500).json({ err: error.message });
  }
});
/**
 * Sends every row of the admincofigurations collection from the database to the frontend
 */
router.get('/getAdminConfigurations', [authJwt.verifyToken], async (req, res) => {
  try {
    const configurations = await mongodb.getAdminConfigurations();
    return res.status(201).json(configurations);
  } catch (error) {
    return res.status(500).json({err: error.message});
  }
  
})

/**
 * Sends a specific adminconfiguration for the frontend by id
 */
router.get('/getAdminConfigurations/:id', [authJwt.verifyToken], async (req, res) => {
  try {
    const configuration = await mongodb.getAdminConfigurationById(req.params.id);
    return res.status(201).json(configuration);
  } catch (error) {
    return res.status(500).json({err: error.message});
  }
  
})

/**
 * Sends a specific custom simulation for the frontend by id
 */
router.get('/getCustomSimulations/:id', [authJwt.verifyToken], async (req, res) => {
  try {
    const customSimulations = await mongodb.getCustomSimulations(req.params.id);
    return res.status(201).json(customSimulations);
  } catch (error) {
    return res.status(500).json({err: error.message});
  }
  
})

/**
 * Sends the configuration made by the admin to the database
 */
router.post('/adminConfiguration', [authJwt.verifyToken, authRole.isAdmin], async (req, res) => {
  const { configs, shortDescription } = req.body || {};
  if (!Array.isArray(configs) || configs.length !== 3 ||
      configs.some(content => typeof content !== 'string' || !content.trim()) ||
      (shortDescription !== undefined && typeof shortDescription !== 'string')) {
    return res.status(400).json({ message: 'Provide the three configuration files.' });
  }

  try {
    const configFiles = {
      APPLIANCES_FILE: await mongodb.saveFile('appliances.xml', configs[0]),
      DEVICES_FILE: await mongodb.saveFile('devices.xml', configs[1]),
      INSTANCES_FILE: await mongodb.saveFile('Instances.xml', configs[2])
    };
    await mongodb.addAdminConfiguration({
      user: req.userId,
      time: new Date().toISOString(),
      shortDescription,
      configFiles
    });
    return res.status(201).json({ message: 'Configuration uploaded.' });
  } catch (error) {
    console.error('Failed to save admin configuration:', error);
    return res.status(500).json({ message: 'Could not save the configuration.' });
  }
});


/**
 * Parses the retrieved config files to XMLs and saves them into the MongoDB,
 * then returns an object containing the IDs of the newly created files.
 */
async function saveResourceFiles(config) {
  const parser = new Parser(xmlParserOptions.getParserOptions('$'));

  const plainAppliances = config.appliances;
  const plainDevices = config.devices;
  const plainInstances = config.instances;


  const appliances = parser.parse(plainAppliances);
  const devices = parser.parse(plainDevices);
  const instances = parser.parse(plainInstances);

  const xmlFileHeader = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

  console.log(appliances);
  console.log(devices);
  console.log(instances);

  const appliancesId = await mongodb.saveFile('appliances.xml',xmlFileHeader + appliances);
  const devicesId = await mongodb.saveFile('devices.xml', xmlFileHeader + devices);
  const instancesId = await mongodb.saveFile('Instances.xml', xmlFileHeader + instances);

  return {
    appliancesId: appliancesId,
    devicesId: devicesId,
    instancesId: instancesId
  }
}

// Checks whether the body of the configuration request meets the requirements or not
function checkConfigurationRequestBody(req){
  return req.appliances && req.devices && !isEmpty(req.appliances) && !isEmpty(req.devices)
}
module.exports = router
