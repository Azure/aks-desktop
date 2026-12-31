// Copyright (c) Microsoft Corporation.
// Licensed under the Apache License. See LICENSE.

'use strict';

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const FIRST_PARTY_PATTERNS = [
  /^AKS desktop\.exe$/i,
  /^headlamp-server\.exe$/i,
  /^elevate\.exe$/i,
  /__uninstaller(?:-nsis-[^.]+)?\.exe$/i,
  /^aks-desktop-.+-win-(?:x64|arm64)\.exe$/i,
];
const JOB_TOKEN_VARIABLES = [
  'SYSTEM_ACCESSTOKEN',
  'ENDPOINT_AUTH_SYSTEMVSSCONNECTION',
  'ENDPOINT_AUTH_PARAMETER_SYSTEMVSSCONNECTION_ACCESSTOKEN',
];
const REQUIRED_CONFIGURATION = [
  'AKSD_ESRP_CLI_DLL_PATH',
  'AKSD_ESRP_APP_REGISTRATION_CLIENT_ID',
  'AKSD_ESRP_TENANT_ID',
  'AKSD_ESRP_CLIENT_ID',
  'AKSD_ESRP_AKV_NAME',
  'AKSD_ESRP_CERT_NAME',
  'AKSD_ESRP_DOTNET_VERSION',
  'SYSTEM_JOBID',
  'SYSTEM_PLANID',
  'SYSTEM_HOSTTYPE',
];
let serviceConnectionIdPromise;

/** Copies an environment without the variables that can hold the Azure DevOps job token. */
function withoutJobToken(env) {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !JOB_TOKEN_VARIABLES.includes(name.toUpperCase()))
  );
}

function elevateSha256(manifestPath = path.join(
  __dirname,
  'nsis-aslr',
  'stock-bundle.sha256'
)) {
  const line = fs.readFileSync(manifestPath, 'utf8')
    .split(/\r?\n/)
    .find(value => / {2}elevate\.exe$/.test(value));
  const match = /^([a-f0-9]{64}) {2}elevate\.exe$/.exec(line ?? '');
  if (!match) throw new Error(`Missing elevate.exe checksum in ${manifestPath}`);
  return match[1];
}

function requireEnvironment(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable ${name}`);
  }
  return value;
}

/** Windows can keep new files locked. A cleanup failure must not replace the signing result. */
function removeTemporary(directory) {
  try {
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  } catch (error) {
    console.warn(`Could not remove temporary directory ${directory}: ${error.message}`);
  }
}

function isFirstPartyExecutable(filePath) {
  const basename = filePath.split(/[\\/]/).at(-1);
  return FIRST_PARTY_PATTERNS.some(pattern => pattern.test(basename));
}

/**
 * Resolves a file that the broker may sign, or returns false.
 * Electron Builder signs elevate.exe outside the output directory, so that result also
 * has the SHA-256 that the bytes must match.
 */
function allowedSigningTarget(file, outputRoot) {
  const realRoot = fs.realpathSync(outputRoot);
  const originalStat = fs.lstatSync(file);
  if (!originalStat.isFile() || originalStat.nlink !== 1) return false;
  const realFile = fs.realpathSync(file);
  const relative = path.relative(realRoot, realFile);
  const insideOutput =
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`);
  const normalized = insideOutput
    ? relative.split(path.sep).join('/')
    : undefined;
  if (
    normalized &&
    isFirstPartyExecutable(normalized) &&
    (
      /^(?:win-[^/]+\/)?AKS desktop\.exe$/i.test(normalized) ||
      /^(?:win-[^/]+\/)?resources\/headlamp-server\.exe$/i.test(normalized) ||
      /^aks-desktop-[^/]+__uninstaller(?:-nsis-[^/.]+)?\.exe$/i.test(normalized) ||
      /^aks-desktop-[^/]+-win-(?:x64|arm64)\.exe$/i.test(normalized)
    )
  ) return { file: realFile };
  const parent = path.basename(path.dirname(realFile));
  const staging = path.basename(path.dirname(path.dirname(realFile)));
  if (
    path.basename(realFile).toLowerCase() === 'elevate.exe' &&
    parent === 'resources' &&
    /^elevate-staging-/.test(staging)
  ) return { file: realFile, sha256: elevateSha256() };
  return false;
}

async function resolveServiceConnectionId(
  fetchImpl = fetch,
  env = process.env
) {
  const collectionUri = env.SYSTEM_COLLECTIONURI;
  const projectId = env.SYSTEM_TEAMPROJECTID;
  const token = env.SYSTEM_ACCESSTOKEN;
  const endpointName = env.AKSD_ESRP_SERVICE_CONNECTION;
  assert.ok(collectionUri, 'Missing SYSTEM_COLLECTIONURI');
  assert.ok(projectId, 'Missing SYSTEM_TEAMPROJECTID');
  assert.ok(token, 'Missing SYSTEM_ACCESSTOKEN');
  assert.ok(endpointName, 'Missing AKSD_ESRP_SERVICE_CONNECTION');

  const url = new URL(
    `${projectId}/_apis/serviceendpoint/endpoints`,
    collectionUri
  );
  url.searchParams.set('endpointNames', endpointName);
  url.searchParams.set('api-version', '7.1-preview.4');
  const response = await fetchImpl(url, {
    redirect: 'manual',
    headers: {
      authorization: `Basic ${Buffer.from(`:${token}`).toString('base64')}`,
      accept: 'application/json',
    },
  });
  // Azure DevOps can answer a rejected token with a sign-in page: a redirect or HTTP 203.
  if (response.status !== 200) {
    throw new Error(
      `Unable to resolve ESRP service connection (${response.status} ${response.statusText})`
    );
  }
  const body = await response.json();
  if (!Array.isArray(body.value) || body.value.length !== 1) {
    throw new Error(
      `Expected one ESRP service connection named ${endpointName}, found ${body.value?.length ?? 0}`
    );
  }
  if (!body.value[0].id) {
    throw new Error(`ESRP service connection ${endpointName} has no id`);
  }
  return body.value[0].id;
}

function signingOperations() {
  return [
    {
      keyCode: 'CP-231522',
      operationSetCode: 'SigntoolSign',
      parameters: [
        { parameterName: 'OpusName', parameterValue: 'Microsoft' },
        { parameterName: 'OpusInfo', parameterValue: 'http://www.microsoft.com' },
        { parameterName: 'Append', parameterValue: '/as' },
        { parameterName: 'FileDigest', parameterValue: '/fd "SHA256"' },
        { parameterName: 'PageHash', parameterValue: '/NPH' },
        {
          parameterName: 'TimeStamp',
          parameterValue:
            '/tr "http://rfc3161.gtm.corp.microsoft.com/TSS/HttpTspServer" /td sha256',
        },
      ],
      toolName: 'sign',
      toolVersion: '1.0',
    },
    {
      keyCode: 'CP-231522',
      operationSetCode: 'SigntoolVerify',
      parameters: [{ parameterName: 'VerifyAll', parameterValue: '/all' }],
      toolName: 'sign',
      toolVersion: '1.0',
    },
  ];
}

/** Looks up the service connection once, because every file uses the same one. */
function serviceConnectionId() {
  serviceConnectionIdPromise ??= resolveServiceConnectionId();
  return serviceConnectionIdPromise;
}

function checkConfiguration(env) {
  // This process receives the job token. npm adds node_modules/.bin to PATH, so finding
  // dotnet by name could start an executable that a dependency put there.
  assert.ok(
    env.AKSD_ESRP_DOTNET_PATH && path.isAbsolute(env.AKSD_ESRP_DOTNET_PATH),
    'AKSD_ESRP_DOTNET_PATH must be an absolute path'
  );
  for (const name of REQUIRED_CONFIGURATION) {
    assert.ok(env[name], `Missing ${name}`);
  }
}

/** Checks what signing needs before the build, which otherwise runs for a long time before it signs. */
async function prepareSigning(env = process.env) {
  checkConfiguration(env);
  for (const name of ['AKSD_ESRP_DOTNET_PATH', 'AKSD_ESRP_CLI_DLL_PATH']) {
    assert.ok(fs.existsSync(env[name]), `${name} does not exist: ${env[name]}`);
  }
  await serviceConnectionId();
}

function esrpCommand(filePath, connectionId, env = process.env) {
  checkConfiguration(env);
  const command = env.AKSD_ESRP_DOTNET_PATH;
  const cliPath = env.AKSD_ESRP_CLI_DLL_PATH;
  const clientId = env.AKSD_ESRP_APP_REGISTRATION_CLIENT_ID;
  const tenantId = env.AKSD_ESRP_TENANT_ID;
  const esrpClientId = env.AKSD_ESRP_CLIENT_ID;
  const akvName = env.AKSD_ESRP_AKV_NAME;
  const certName = env.AKSD_ESRP_CERT_NAME;
  const dotnetVersion = env.AKSD_ESRP_DOTNET_VERSION;

  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'aksd-esrp-'));
  const patternPath = path.join(temporary, 'pattern.txt');
  const parametersPath = path.join(temporary, 'parameters.json');
  fs.writeFileSync(patternPath, filePath.split(/[\\/]/).at(-1));
  fs.writeFileSync(parametersPath, JSON.stringify(signingOperations()));
  const federatedTokenData = {
    jobId: env.SYSTEM_JOBID,
    planId: env.SYSTEM_PLANID,
    projectId: env.SYSTEM_TEAMPROJECTID,
    hub: env.SYSTEM_HOSTTYPE,
    uri: env.SYSTEM_COLLECTIONURI,
    managedIdentityId: clientId,
    managedIdentityTenantId: tenantId,
    serviceConnectionId: connectionId,
    systemAccessTokenSource: 'stdin',
  };
  const cliVersion = path.basename(path.dirname(path.dirname(cliPath)));

  return {
    command,
    args: [
      cliPath,
      'vsts.sign',
      '-a',
      clientId,
      '-d',
      tenantId,
      '-k',
      JSON.stringify({ akv: akvName }),
      '-z',
      JSON.stringify({ akv: akvName, cert: certName }),
      '-f',
      path.dirname(filePath),
      '-p',
      patternPath,
      '-u',
      'false',
      '-x',
      'regularSigning',
      '-b',
      'input.json',
      '-l',
      'AzSecPack_PublisherPolicyProd.xml',
      '-y',
      'inlineSignParams',
      '-j',
      parametersPath,
      '-c',
      '9997',
      '-t',
      '45',
      '-g',
      '10',
      '-v',
      'Tls12',
      '-s',
      'https://api.esrp.microsoft.com/api/v2',
      '-m',
      '0',
      '-o',
      'Microsoft',
      '-i',
      'http://www.microsoft.com',
      '-n',
      '5',
      '-r',
      'true',
      '-w',
      dotnetVersion,
      '-skipAdoReportAttachment',
      'false',
      '-pendingAnalysisWaitTimeoutMinutes',
      '5',
      '-adoTaskVersion',
      cliVersion,
      '-resourceUri',
      'https://msazurecloud.onmicrosoft.com/api.esrp.microsoft.com',
      '-esrpClientId',
      esrpClientId,
      '-useMSIAuthentication',
      'true',
      '-federatedTokenData',
      JSON.stringify(federatedTokenData),
    ],
    temporary,
  };
}

function runEsrp(
  filePath,
  connectionId,
  env = process.env,
  spawn = childProcess.spawn
) {
  const { command, args, temporary } = esrpCommand(filePath, connectionId, env);
  const child = spawn(command, args, {
    env: withoutJobToken(env),
    stdio: ['pipe', 'inherit', 'inherit'],
  });

  return new Promise((resolve, reject) => {
    let inputError;
    // Unhandled, this would crash the broker when the CLI exits before reading the token.
    child.stdin.once('error', error => { inputError = error; });
    child.once('error', error => {
      removeTemporary(temporary);
      reject(error);
    });
    child.once('close', code => {
      removeTemporary(temporary);
      if (code === 0 && !inputError) resolve();
      else {
        const reason = code === 0 ? inputError.message : code;
        reject(new Error(`ESRP signing failed for ${filePath} (${reason})`));
      }
    });
    child.stdin.end(`${env.SYSTEM_ACCESSTOKEN}\n`);
  });
}

async function sign(filePath) {
  if (!isFirstPartyExecutable(filePath)) {
    console.log(`Leaving third-party executable unsigned: ${filePath}`);
    return;
  }
  if (process.env.AKSD_ESRP_BROKER_URL) {
    const body = JSON.stringify({ file: path.resolve(filePath) });
    await new Promise((resolve, reject) => {
      const request = http.request(`${process.env.AKSD_ESRP_BROKER_URL}/sign`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${requireEnvironment('AKSD_ESRP_BROKER_TOKEN')}`,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
      }, response => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk));
        response.once('end', () => {
          if (response.statusCode >= 200 && response.statusCode < 300) {
            resolve();
          } else {
            reject(new Error(
              `Signing broker rejected ${filePath}: ${response.statusCode} ${Buffer.concat(chunks).toString('utf8')}`
            ));
          }
        });
      });
      request.once('error', reject);
      request.end(body);
    });
    return;
  }
  if (!process.env.AKSD_ESRP_CLI_DLL_PATH) {
    if (process.env.AKSD_ESRP_REQUIRED === 'true') {
      throw new Error(`Required ESRP configuration is unavailable for ${filePath}`);
    }
    return;
  }

  const connectionId = await serviceConnectionId();
  // The parent of the broker is blocked while packaging runs, which would delay console.log.
  fs.writeSync(1, `Signing ${filePath}\n`);
  await runEsrp(path.resolve(filePath), connectionId);
}

module.exports = {
  allowedSigningTarget,
  elevateSha256,
  esrpCommand,
  isFirstPartyExecutable,
  prepareSigning,
  removeTemporary,
  resolveServiceConnectionId,
  runEsrp,
  sign,
  signingOperations,
  withoutJobToken,
};
