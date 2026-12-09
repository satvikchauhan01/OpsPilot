@description('Azure region for add-on services (defaults to the Resource Group location of your existing VM).')
param location string = resourceGroup().location

@description('Short lowercase prefix used for naming new add-on resources.')
@minLength(3)
@maxLength(12)
param namePrefix string = 'opspilot'

@description('Name of your existing OpsPilot Linux VM in this Resource Group.')
param existingVmName string

@description('Object ID (principalId) of the existing VM System-Assigned Managed Identity.')
param vmPrincipalId string

@description('Public domain pointing at your existing VM (e.g. opspilot-main.duckdns.org).')
param domainName string = ''

@secure()
@description('Shared token matching ALERTMANAGER_WEBHOOK_TOKEN for Azure Monitor webhook alerts.')
param webhookToken string = ''

var uniqueSuffix = uniqueString(resourceGroup().id, namePrefix, existingVmName)
var storageName = toLower('${take(replace(namePrefix, '-', ''), 10)}${uniqueSuffix}')
var acrName = toLower('${take(replace(namePrefix, '-', ''), 10)}acr${take(uniqueSuffix, 8)}')
var keyVaultName = '${take(namePrefix, 12)}-kv-${take(uniqueSuffix, 8)}'
var lawName = '${namePrefix}-law-${take(uniqueSuffix, 6)}'

var roleKeyVaultSecretsUser = subscriptionResourceId(
  'Microsoft.Authorization/roleDefinitions',
  '4633458b-17de-408a-b874-0445c86b69e6'
)
var roleStorageBlobDataContributor = subscriptionResourceId(
  'Microsoft.Authorization/roleDefinitions',
  'ba92f5b4-2d11-453d-a403-e96b0029c9fe'
)
var roleAcrPull = subscriptionResourceId(
  'Microsoft.Authorization/roleDefinitions',
  '7f951dda-4ed3-4680-a7ca-43fe172d538d'
)

resource existingVm 'Microsoft.Compute/virtualMachines@2024-03-01' existing = {
  name: existingVmName
}

resource logAnalytics 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: lawName
  location: location
  properties: {
    sku: {
      name: 'PerGB2018'
    }
    retentionInDays: 30
    features: {
      enableLogAccessUsingOnlyResourcePermissions: true
    }
  }
}

resource acr 'Microsoft.ContainerRegistry/registries@2023-07-01' = {
  name: acrName
  location: location
  sku: {
    name: 'Basic'
  }
  properties: {
    adminUserEnabled: false
    publicNetworkAccess: 'Enabled'
  }
}

resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: storageName
  location: location
  sku: {
    name: 'Standard_LRS'
  }
  kind: 'StorageV2'
  properties: {
    accessTier: 'Hot'
    allowBlobPublicAccess: false
    allowSharedKeyAccess: false
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
  }
}

resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: storage
  name: 'default'
  properties: {
    isVersioningEnabled: true
  }
}

resource postmortemContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobService
  name: 'postmortems'
  properties: {
    publicAccess: 'None'
  }
}

resource auditArchiveContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobService
  name: 'audit-archives'
  properties: {
    publicAccess: 'None'
  }
}

resource keyVault 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: keyVaultName
  location: location
  properties: {
    sku: {
      family: 'A'
      name: 'standard'
    }
    tenantId: subscription().tenantId
    enableRbacAuthorization: true
    enableSoftDelete: true
    softDeleteRetentionInDays: 7
    publicNetworkAccess: 'Enabled'
  }
}

resource keyVaultDiagnostics 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = {
  name: '${namePrefix}-kv-audit-to-law'
  scope: keyVault
  properties: {
    workspaceId: logAnalytics.id
    logs: [
      {
        categoryGroup: 'audit'
        enabled: true
      }
    ]
    metrics: [
      {
        category: 'AllMetrics'
        enabled: true
      }
    ]
  }
}

resource vmKeyVaultRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(keyVault.id, existingVm.id, roleKeyVaultSecretsUser)
  scope: keyVault
  properties: {
    roleDefinitionId: roleKeyVaultSecretsUser
    principalId: vmPrincipalId
    principalType: 'ServicePrincipal'
  }
}

resource vmStorageRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(storage.id, existingVm.id, roleStorageBlobDataContributor)
  scope: storage
  properties: {
    roleDefinitionId: roleStorageBlobDataContributor
    principalId: vmPrincipalId
    principalType: 'ServicePrincipal'
  }
}

resource vmAcrRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(acr.id, existingVm.id, roleAcrPull)
  scope: acr
  properties: {
    roleDefinitionId: roleAcrPull
    principalId: vmPrincipalId
    principalType: 'ServicePrincipal'
  }
}

resource monitorActionGroup 'Microsoft.Insights/actionGroups@2023-01-01' = if (!empty(domainName) && !empty(webhookToken)) {
  name: '${namePrefix}-webhook-ag'
  location: 'Global'
  properties: {
    groupShortName: 'OpsPilotAG'
    enabled: true
    webhookReceivers: [
      {
        name: 'opspilot-server'
        serviceUri: 'https://${domainName}/api/webhooks/azure-monitor?token=${webhookToken}'
        useCommonAlertSchema: true
      }
    ]
  }
}

resource vmCpuAlert 'Microsoft.Insights/metricAlerts@2018-03-01' = if (!empty(domainName) && !empty(webhookToken)) {
  name: '${namePrefix}-vm-cpu-high'
  location: 'Global'
  properties: {
    description: 'Fires when the existing OpsPilot k3s VM CPU stays above 85% for 5 minutes.'
    severity: 2
    enabled: true
    scopes: [
      existingVm.id
    ]
    evaluationFrequency: 'PT1M'
    windowSize: 'PT5M'
    criteria: {
      'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria'
      allOf: [
        {
          name: 'HighCpuPercentage'
          metricName: 'Percentage CPU'
          operator: 'GreaterThan'
          threshold: 85
          timeAggregation: 'Average'
          criterionType: 'StaticThresholdCriterion'
        }
      ]
    }
    actions: [
      {
        actionGroupId: monitorActionGroup.id
      }
    ]
  }
}

resource nsgChangeActivityAlert 'Microsoft.Insights/activityLogAlerts@2020-10-01' = if (!empty(domainName) && !empty(webhookToken)) {
  name: '${namePrefix}-nsg-change-alert'
  location: 'Global'
  properties: {
    description: 'Fires when a Network Security Group or Security Rule is created or modified in this Resource Group.'
    enabled: true
    scopes: [
      resourceGroup().id
    ]
    condition: {
      allOf: [
        {
          field: 'category'
          equals: 'Administrative'
        }
        {
          field: 'resourceType'
          equals: 'Microsoft.Network/networkSecurityGroups'
        }
      ]
    }
    actions: {
      actionGroups: [
        {
          actionGroupId: monitorActionGroup.id
        }
      ]
    }
  }
}

output keyVaultName string = keyVault.name
output keyVaultUri string = keyVault.properties.vaultUri
output storageAccountName string = storage.name
output storageBlobEndpoint string = storage.properties.primaryEndpoints.blob
output acrLoginServer string = acr.properties.loginServer
output logAnalyticsWorkspaceId string = logAnalytics.id
output logAnalyticsCustomerId string = logAnalytics.properties.customerId
