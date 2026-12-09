<#
.SYNOPSIS
    Azure infrastructure deployment, existing-VM attachment, security posture audit, and KQL threat hunting for OpsPilot.

.EXAMPLE
    .\scripts\azure-ops.ps1 -Action ValidateBicep -ResourceGroup rg-opspilot -ParametersFile infra\azure\parameters.example.json
    .\scripts\azure-ops.ps1 -Action AttachExistingVm -ResourceGroup opspilot -VmName opspilot-vm -Domain opspilot-main.duckdns.org
    .\scripts\azure-ops.ps1 -Action AuditPosture -ResourceGroup opspilot
    .\scripts\azure-ops.ps1 -Action HuntKql -WorkspaceId "<log-analytics-customer-id>" -HoursBack 24
#>

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('ValidateBicep', 'Deploy', 'AttachExistingVm', 'AuditPosture', 'HuntKql')]
    [string]$Action,

    [string]$ResourceGroup = 'opspilot',
    [string]$Location = 'centralindia',
    [string]$BicepFile = '',
    [string]$AddonsBicepFile = '',
    [string]$ParametersFile = '',
    [string]$VmName = '',
    [string]$Domain = '',
    [string]$EnvCloudPath = '',
    [switch]$SyncSecretsFromEnvCloud,
    [string]$WorkspaceId = '',
    [int]$HoursBack = 24
)

$ErrorActionPreference = 'Stop'
$scriptDir = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
if (-not $BicepFile) { $BicepFile = Join-Path $scriptDir '..\infra\azure\main.bicep' }
if (-not $AddonsBicepFile) { $AddonsBicepFile = Join-Path $scriptDir '..\infra\azure\existing-vm-addons.bicep' }
if (-not $EnvCloudPath) { $EnvCloudPath = Join-Path $scriptDir '..\.env.cloud' }

function Require-AzCli {
    $cmd = Get-Command az -ErrorAction SilentlyContinue
    if (-not $cmd) {
        $wbin = 'C:\Program Files\Microsoft SDKs\Azure\CLI2\wbin'
        if (Test-Path $wbin) {
            $env:PATH = "$wbin;$env:PATH"
            $cmd = Get-Command az -ErrorAction SilentlyContinue
        }
    }
    if (-not $cmd) {
        throw 'Azure CLI (az) was not found. Install Azure CLI and run "az login" first.'
    }
}

function Read-DotEnvMap([string]$Path) {
    $map = @{}
    if (-not (Test-Path $Path)) { return $map }
    foreach ($line in Get-Content $Path) {
        $trimmed = $line.Trim()
        if (-not $trimmed -or $trimmed.StartsWith('#')) { continue }
        $idx = $trimmed.IndexOf('=')
        if ($idx -lt 1) { continue }
        $k = $trimmed.Substring(0, $idx).Trim()
        $v = $trimmed.Substring($idx + 1).Trim().Trim('"').Trim("'")
        $map[$k] = $v
    }
    return $map
}

function Invoke-ValidateOrDeploy {
    param([bool]$Apply)
    Require-AzCli
    if (-not (Test-Path $BicepFile)) { throw "Bicep template not found: $BicepFile" }

    if ($Apply) {
        Write-Host "Ensuring resource group '$ResourceGroup' exists in '$Location'..." -ForegroundColor Cyan
        az group create --name $ResourceGroup --location $Location | Out-Null
    }

    $verb = if ($Apply) { 'create' } else { 'validate' }
    $azArgs = @('deployment', 'group', $verb, '--resource-group', $ResourceGroup, '--template-file', $BicepFile)
    if ($ParametersFile) { $azArgs += @('--parameters', $ParametersFile) }

    Write-Host "Running az deployment group $verb..." -ForegroundColor Cyan
    & az @azArgs
    if ($LASTEXITCODE -ne 0) { throw "az deployment group $verb failed with exit code $LASTEXITCODE" }
}

function Invoke-AttachExistingVm {
    Require-AzCli
    if (-not (Test-Path $AddonsBicepFile)) { throw "Add-on Bicep template not found: $AddonsBicepFile" }
    if (-not $VmName) {
        $vms = az vm list --resource-group $ResourceGroup --query '[].name' -o json | ConvertFrom-Json
        if ($vms.Count -eq 1) {
            $VmName = $vms[0]
            Write-Host "Auto-detected existing VM: $VmName" -ForegroundColor Cyan
        } else {
            throw "Specify -VmName <existing-vm-name> (found $($vms.Count) VMs in '$ResourceGroup')."
        }
    }

    Write-Host "[1/4] Enabling System-Assigned Managed Identity on VM '$VmName'..." -ForegroundColor Cyan
    az vm identity assign --resource-group $ResourceGroup --name $VmName | Out-Null
    $principalId = az vm show --resource-group $ResourceGroup --name $VmName --query identity.principalId -o tsv
    if (-not $principalId) { throw "Failed to assign or read Managed Identity on VM '$VmName'." }

    $envMap = Read-DotEnvMap $EnvCloudPath
    if (-not $Domain -and $envMap['DOMAIN']) { $Domain = $envMap['DOMAIN'] }
    $webhookToken = if ($envMap['ALERTMANAGER_WEBHOOK_TOKEN']) { $envMap['ALERTMANAGER_WEBHOOK_TOKEN'] } else { '' }

    Write-Host "[2/4] Deploying Key Vault, Blob Storage, ACR, Log Analytics & Azure Monitor alerts..." -ForegroundColor Cyan
    $tmpParams = [System.IO.Path]::GetTempFileName()
    try {
        @{
            '$schema'      = 'https://schema.management.azure.com/schemas/2019-04-01/deploymentParameters.json#'
            contentVersion = '1.0.0.0'
            parameters     = @{
                existingVmName = @{ value = $VmName }
                vmPrincipalId  = @{ value = $principalId }
                domainName     = @{ value = $Domain }
                webhookToken   = @{ value = $webhookToken }
            }
        } | ConvertTo-Json -Depth 5 | Set-Content -Path $tmpParams -Encoding utf8

        $deployOut = az deployment group create `
            --resource-group $ResourceGroup `
            --template-file $AddonsBicepFile `
            --parameters "@$tmpParams" `
            --query 'properties.outputs' -o json | ConvertFrom-Json
        if ($LASTEXITCODE -ne 0) { throw 'Add-on deployment failed.' }
    } finally {
        Remove-Item $tmpParams -ErrorAction SilentlyContinue
    }

    $kvName = $deployOut.keyVaultName.value
    $kvUri = $deployOut.keyVaultUri.value
    $blobUrl = $deployOut.storageBlobEndpoint.value
    $lawId = $deployOut.logAnalyticsCustomerId.value

    if ($SyncSecretsFromEnvCloud) {
        Write-Host "[3/4] Granting current signed-in user Key Vault Secrets Officer to upload .env.cloud secrets..." -ForegroundColor Cyan
        $meOid = az ad signed-in-user show --query id -o tsv
        $kvScope = az keyvault show --name $kvName --resource-group $ResourceGroup --query id -o tsv
        az role assignment create --assignee-object-id $meOid --assignee-principal-type User --role 'Key Vault Secrets Officer' --scope $kvScope | Out-Null

        $secretMap = @{
            'MONGODB_URI'                = 'mongodb-uri'
            'GEMINI_API_KEY'             = 'gemini-api-key'
            'GEMINI_RELAY_TOKEN'         = 'gemini-relay-token'
            'ADMIN_PASSWORD'             = 'admin-password'
            'SESSION_SECRET'             = 'session-secret'
            'ALERTMANAGER_WEBHOOK_TOKEN' = 'alertmanager-webhook-token'
        }
        foreach ($entry in $secretMap.GetEnumerator()) {
            $val = $envMap[$entry.Key]
            if (-not $val) { continue }
            $saved = $false
            for ($attempt = 1; $attempt -le 5; $attempt++) {
                az keyvault secret set --vault-name $kvName --name $entry.Value --value $val 2>$null | Out-Null
                if ($LASTEXITCODE -eq 0) { $saved = $true; break }
                if ($attempt -eq 1) { Write-Host '  Waiting for Azure RBAC propagation on Key Vault...' -ForegroundColor DarkGray }
                Start-Sleep -Seconds 8
            }
            if ($saved) { Write-Host "  Synced secret: $($entry.Value)" -ForegroundColor Green }
            else { Write-Warning "Could not sync secret '$($entry.Value)' (RBAC may still be propagating; retry shortly)." }
        }
    } else {
        Write-Host "[3/4] Skipped secret sync (pass -SyncSecretsFromEnvCloud to push .env.cloud secrets into Key Vault)." -ForegroundColor Yellow
    }

    Write-Host "`n[4/4] Add these lines to your .env.cloud, then run 'npm.cmd run cloud -- deploy':" -ForegroundColor Green
    Write-Host "AZURE_KEY_VAULT_NAME=$kvName"
    Write-Host "AZURE_KEY_VAULT_URL=$kvUri"
    Write-Host "AZURE_STORAGE_ACCOUNT_URL=$blobUrl"
    Write-Host "# Log Analytics Customer ID (for -Action HuntKql): $lawId"
}

function Invoke-AuditPosture {
    Require-AzCli
    Write-Host "=== Auditing Azure Security Posture in Resource Group '$ResourceGroup' ===" -ForegroundColor Cyan

    Write-Host "`n[1/4] Network Security Groups (checking for 0.0.0.0/0 / '*' inbound on management ports)..." -ForegroundColor Yellow
    $nsgs = az network nsg list --resource-group $ResourceGroup -o json | ConvertFrom-Json
    foreach ($nsg in $nsgs) {
        foreach ($rule in $nsg.securityRules) {
            $openSrc = $rule.sourceAddressPrefix -in @('*', '0.0.0.0/0', 'Internet')
            $mgmtPort = $rule.destinationPortRange -in @('22', '3389', '6443', '9090', '3000', '*')
            if ($rule.direction -eq 'Inbound' -and $rule.access -eq 'Allow' -and $openSrc -and $mgmtPort) {
                Write-Warning "HIGH RISK: NSG '$($nsg.name)' rule '$($rule.name)' allows $($rule.sourceAddressPrefix) -> port $($rule.destinationPortRange)"
            } else {
                Write-Host "  OK: $($nsg.name)/$($rule.name) ($($rule.access) $($rule.direction) $($rule.sourceAddressPrefix) -> $($rule.destinationPortRange))"
            }
        }
    }

    Write-Host "`n[2/4] Key Vaults (checking RBAC authorization & soft-delete)..." -ForegroundColor Yellow
    $vaults = az keyvault list --resource-group $ResourceGroup -o json | ConvertFrom-Json
    foreach ($v in $vaults) {
        $detail = az keyvault show --name $v.name -o json | ConvertFrom-Json
        $rbac = [bool]$detail.properties.enableRbacAuthorization
        $softDel = [bool]$detail.properties.enableSoftDelete
        Write-Host "  KeyVault '$($v.name)': RBAC=$rbac SoftDelete=$softDel PublicAccess=$($detail.properties.publicNetworkAccess)"
        if (-not $rbac) { Write-Warning "Key Vault '$($v.name)' does not enforce Azure RBAC authorization." }
    }

    Write-Host "`n[3/4] Storage Accounts (checking public blob access disabled & TLS 1.2)..." -ForegroundColor Yellow
    $accounts = az storage account list --resource-group $ResourceGroup -o json | ConvertFrom-Json
    foreach ($sa in $accounts) {
        $pubBlob = [bool]$sa.allowBlobPublicAccess
        $httpsOnly = [bool]$sa.enableHttpsTrafficOnly
        Write-Host "  Storage '$($sa.name)': AllowBlobPublicAccess=$pubBlob HttpsOnly=$httpsOnly MinTLS=$($sa.minimumTlsVersion)"
        if ($pubBlob -or -not $httpsOnly) {
            Write-Warning "Storage Account '$($sa.name)' weakens transport or public-access isolation."
        }
    }

    Write-Host "`n[4/4] VM Managed Identities & Scope..." -ForegroundColor Yellow
    $vms = az vm list --resource-group $ResourceGroup -o json | ConvertFrom-Json
    foreach ($vm in $vms) {
        $principalId = $vm.identity.principalId
        if (-not $principalId) {
            Write-Warning "VM '$($vm.name)' has no Managed Identity configured."
            continue
        }
        $roles = az role assignment list --assignee $principalId --all -o json | ConvertFrom-Json
        foreach ($r in $roles) {
            Write-Host "  VM '$($vm.name)' -> $($r.roleDefinitionName) on $($r.scope)"
        }
    }
}

function Invoke-HuntKql {
    Require-AzCli
    if (-not $WorkspaceId) { throw 'Specify -WorkspaceId <Log Analytics Workspace Customer ID (GUID)> for HuntKql.' }

    $queries = [ordered]@{
        'KeyVaultSecretAccess' = @"
AzureDiagnostics
| where TimeGenerated > ago(${HoursBack}h)
| where ResourceProvider == "MICROSOFT.KEYVAULT" and OperationName has "Secret"
| summarize Attempts = count(), DistinctIPs = dcount(CallerIPAddress) by OperationName, ResultSignature, CallerIPAddress
| order by Attempts desc
"@
        'VmSshAuthFailures' = @"
Syslog
| where TimeGenerated > ago(${HoursBack}h)
| where Facility == "authpriv" and SyslogMessage has_any ("Failed password", "Invalid user", "Connection closed by authenticating user")
| summarize Failures = count() by Computer, bin(TimeGenerated, 15m)
| order by TimeGenerated desc
"@
        'AzureControlPlaneChanges' = @"
AzureActivity
| where TimeGenerated > ago(${HoursBack}h)
| where CategoryValue == "Administrative" and ActivityStatusValue == "Success"
| project TimeGenerated, Caller, CallerIpAddress, OperationNameValue, ResourceGroup, _ResourceId
| order by TimeGenerated desc
| take 25
"@
    }

    foreach ($entry in $queries.GetEnumerator()) {
        Write-Host "`n=== KQL Hunt: $($entry.Key) (last ${HoursBack}h) ===" -ForegroundColor Cyan
        az monitor log-analytics query --workspace $WorkspaceId --analytics-query $entry.Value -o table
    }
}

switch ($Action) {
    'ValidateBicep'    { Invoke-ValidateOrDeploy -Apply:$false }
    'Deploy'           { Invoke-ValidateOrDeploy -Apply:$true }
    'AttachExistingVm' { Invoke-AttachExistingVm }
    'AuditPosture'     { Invoke-AuditPosture }
    'HuntKql'          { Invoke-HuntKql }
}
