// AK Dialer Pro — configuration from the environment (.env file or real environment variables).
// Secrets live here, never in the code or the database. A value set in the environment wins over
// the same setting saved in Settings; leave it unset to keep using the Settings page.
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const ENV_FILE = process.env.AKD_ENV_FILE || path.join(__dirname, '..', '.env');
if (fs.existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);   // never overrides variables already set in the real environment

// environment variable → settings key it overrides
const SETTING_ENV = {
  telephony_driver: 'AKD_TELEPHONY_DRIVER',
  ari_url: 'AKD_ARI_URL',
  ari_user: 'AKD_ARI_USER',
  ari_pass: 'AKD_ARI_PASS',
  ari_app: 'AKD_ARI_APP',
  crm_api_base: 'AKD_CRM_API_BASE',
};

// a setting forced by the environment, or undefined when the environment does not set it
function envSetting(key) {
  const name = SETTING_ENV[key]; if (!name) return undefined;
  const v = process.env[name];
  return v === undefined || v === '' ? undefined : v;
}

module.exports = { ENV_FILE, SETTING_ENV, envSetting };
