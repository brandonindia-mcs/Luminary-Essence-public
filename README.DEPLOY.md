Great timing — a brand new account is a clean slate. Here's the full deployment sequence. The architecture will be:
domain.com          → CloudFront → S3 bucket (your index.html)
api.domain.com      → API Gateway → Lambda (your server.js proxy)

## Phase 1 — Configure AWS CLI
```bash
aws configure
```
Enter when prompted:

- Access Key ID → create one at console.aws.amazon.com → IAM → Users → your - user → Security credentials → Create access key
- Secret Access Key → shown once at creation time
- Default region → xx-xxx-1 (required for ACM certs that work with - CloudFront)
- Default output format → json

Verify it works:
```bash
aws sts get-caller-identity
```
You should see your account ID returned.

## Phase 2 — Adapt Server.js for Lambda
Lambda doesn't run app.listen() — it needs an exported handler. Install the adapter:
```bash
for l in $(cat ~/appdev/env.production);do export "$l";done
cd ~/$APP_NAME/$APP_BACKEND_DIRECTORY
npm install serverless-http
```
Add these two lines to the very bottom of `server.js`, replacing the existing `app.listen` block:
```javascript
// Comment out or delete the existing app.listen block:
// app.listen(PORT, () => { ... });

// Add these two lines instead:
const serverless = require('serverless-http');
module.exports.handler = serverless(app);
```
For local dev you'll want `app.listen` back, so keep it commented rather than deleted.

## Phase 3 — Create IAM Role for Lambda
```bash
# Create the trust policy file
cat > /tmp/lambda-trust.json << 'EOF'
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": { "Service": "lambda.amazonaws.com" },
    "Action": "sts:AssumeRole"
  }]
}
EOF

# Create the role
aws iam create-role \
  --role-name $SERVICE_PRINCIPAL \
  --assume-role-policy-document file:///tmp/lambda-trust.json

# Attach basic execution policy (allows CloudWatch logging)
aws iam attach-role-policy \
  --role-name $SERVICE_PRINCIPAL \
  --policy-arn arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole
```
Grab your account ID — you'll need it shortly:
```bash
aws sts get-caller-identity --query Account --output text
```

## Phase 4 — Package and Deploy Lambda
```bash
cd ~/$APP_NAME/$APP_BACKEND_DIRECTORY

# Package everything except node_modules (Lambda installs its own)
rm ./$PACKAGE && zip -r $PACKAGE . \
  -x "*.git*" \
  -x "node_modules/*" \
  -x "public/*" \
  -x "Dockerfile" \
  -x "create-password-hash.js" \
  -x "encrypt-key.js" \
  -x ".env*"

# Deploy the Lambda function (replace AWS_ACCOUNT_ID)
aws lambda create-function \
  --function-name $LAMBDA_FUNCTION_NAME \
  --runtime $NODEJS_VERSION \
  --role arn:aws:iam::$AWS_ACCOUNT_ID:role/$SERVICE_PRINCIPAL \
  --handler server.handler \
  --zip-file fileb://$PACKAGE \
  --timeout 30 \
  --memory-size 256 \
  --region $AWS_REGION
```

## Phase 5 — Set Environment Variables on Lambda
Run the three setup scripts one more time to get fresh values for production:
```bash
node encrypt-key.js           # get ANTHROPIC_API_KEY_ENCRYPTED
node create-password-hash.js  # get PASSWORD_HASH, JWT_SECRET, AUTH_USERNAME
```
Then set them all on the Lambda function:
```bash
aws lambda update-function-configuration \
  --function-name $LAMBDA_FUNCTION_NAME \
  --region $AWS_REGION \
  --environment "Variables={
    ANTHROPIC_API_KEY_ENCRYPTED=$ANTHROPIC_API_KEY_ENCRYPTED,
    ENCRYPTION_SECRET=$ENCRYPTION_SECRET,
    AUTH_USERNAME=$AUTH_USERNAME,
    PASSWORD_HASH=$PASSWORD_HASH,
    JWT_SECRET=$JWT_SECRET,
    JWT_EXPIRES_IN=$JWT_EXPIRES_IN,
    ALLOWED_ORIGINS=$ALLOWED_ORIGINS
  }"
```

## Phase 6 — Create API Gateway
```bash
# Create the HTTP API
aws apigatewayv2 create-api \
  --name $APP_API \
  --protocol-type HTTP \
  --region $AWS_REGION
```
### Wire the API to Lambda:
```bash
AWS_ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
API_ID=$(aws apigatewayv2 get-apis --region $AWS_REGION --query "Items[?Name=='$APP_API'].ApiId" --output text)

echo "Account: $AWS_ACCOUNT_ID"
echo "API ID:  $API_ID"

# Create the Lambda integration
INTEGRATION_ID=$(aws apigatewayv2 create-integration \
  --api-id $API_ID \
  --integration-type AWS_PROXY \
  --integration-uri arn:aws:lambda:$AWS_REGION:$AWS_ACCOUNT_ID:function:$LAMBDA_FUNCTION_NAME \
  --payload-format-version 2.0 \
  --region $AWS_REGION \
  --query IntegrationId --output text)

echo "Integration ID: $INTEGRATION_ID"

# Create the four routes
aws apigatewayv2 create-route --api-id $API_ID --route-key "POST /api/login"   --target integrations/$INTEGRATION_ID --region $AWS_REGION
aws apigatewayv2 create-route --api-id $API_ID --route-key "POST /api/chat"    --target integrations/$INTEGRATION_ID --region $AWS_REGION
aws apigatewayv2 create-route --api-id $API_ID --route-key "POST /api/refresh" --target integrations/$INTEGRATION_ID --region $AWS_REGION
aws apigatewayv2 create-route --api-id $API_ID --route-key "GET /health"       --target integrations/$INTEGRATION_ID --region $AWS_REGION

# Create the default stage with auto-deploy
aws apigatewayv2 create-stage \
  --api-id $API_ID \
  --stage-name '$default' \
  --auto-deploy \
  --region $AWS_REGION

# Grant API Gateway permission to invoke your Lambda
aws lambda add-permission \
  --function-name $LAMBDA_FUNCTION_NAME \
  --statement-id apigateway-invoke \
  --action lambda:InvokeFunction \
  --principal apigateway.amazonaws.com \
  --source-arn "arn:aws:execute-api:$AWS_REGION:$ACCOUNT_ID:$API_ID/*" \
  --region $AWS_REGION

# Get your invoke URL
API_ENDPOINT_URL=$(aws apigatewayv2 get-api \
  --api-id $API_ID \
  --region $AWS_REGION \
  --query ApiEndpoint \
  --output text)
echo $API_ENDPOINT_URL
```
### Verify endpoint:
```bash
curl $API_ENDPOINT_URL/health
# Should return {"status":"ok",...}.
# If it does, then move to Phase 7 (ACM certificates).
# Else goto troubleshooting
```
## Phase 6 troubleshooting
```bash
# Fetch the last 20 log entries
aws logs tail /aws/lambda/$LAMBDA_FUNCTION_NAME \
  --region $AWS_REGION \
  --since 1h

# Make sure dependencies are fully installed first
npm install

# Repackage — note no exclude for node_modules this time
zip -r $PACKAGE . \
  -x "*.git*" \
  -x "public/*" \
  -x ".env" \
  -x "Dockerfile" \
  -x "create-password-hash.js" \
  -x "encrypt-key.js" \
  -x "*.zip"

# Verify node_modules is in there
unzip -l $PACKAGE | grep dotenv

# Redploy
aws lambda update-function-code \
  --function-name $LAMBDA_FUNCTION_NAME \
  --zip-file fileb://$PACKAGE \
  --region $AWS_REGION

# wait until complete
aws lambda wait function-updated \
  --function-name $LAMBDA_FUNCTION_NAME \
  --region $AWS_REGION

# check status
aws lambda get-function-configuration \
  --function-name $LAMBDA_FUNCTION_NAME \
  --region $AWS_REGION \
  --query 'LastUpdateStatus' \
  --output text

# verify endpoint
curl $API_ENDPOINT_URL/health
```
## Phase 7 — Request SSL Certificates via ACM
**Critical**: *must be in same region for CloudFront to use them*.
```bash
# Certificate for the frontend domain
FRONTEND_CERT_ARN_JSON=$(aws acm request-certificate \
  --domain-name $DOMAIN_NAME \
  --subject-alternative-names $WWW_DOMAIN_NAME \
  --validation-method DNS \
  --region $AWS_REGION \
  --output json)

FRONTEND_CERT_ARN=$(echo $FRONTEND_CERT_ARN_JSON|jq -r '.CertificateArn')

# Certificate for the API subdomain
API_CERT_ARN_JSON=$(aws acm request-certificate \
  --domain-name $API_DOMAIN_NAME \
  --validation-method DNS \
  --region $AWS_REGION \
  --output json)

API_CERT_ARN=$(echo $API_CERT_ARN_JSON|jq -r '.CertificateArn')

# Verify Cert ARNs
echo frontend cert arn: $FRONTEND_CERT_ARN
echo backend cert arn: $API_CERT_ARN

# List your certificates and their statuses
aws acm list-certificates \
  --region $AWS_REGION \
  --query 'CertificateSummaryList[*].[DomainName,Status,CertificateArn]' \
  --output table
```
### Get value to add the DNS records
```bash
# Each command returns a CertificateArn.
aws acm describe-certificate\
  --certificate-arn $FRONTEND_CERT_ARN\
  --region $AWS_REGION\
  --query 'Certificate.DomainValidationOptions[*].[DomainName,ResourceRecord.Name,ResourceRecord.Value]'\
  --output table

aws acm describe-certificate\
  --certificate-arn $API_CERT_ARN\
  --region $AWS_REGION\
  --query 'Certificate.DomainValidationOptions[*].[DomainName,ResourceRecord.Name,ResourceRecord.Value]'\
  --output table
# ----------------------------------------------------------------------------+
# |                           DescribeCertificate                             |
# +-----------------+-------------------------+-------------------------------+
# |  api.domain.com |  _yz78.api.domain.com.  |  _blah3.acm-validations.aws.  |
# +-----------------+-------------------------+-------------------------------+
```
This returns CNAME records like:
| AWS Identifier | Name (host) | Value (points to) |
|---|---|---|
| domain.com     | _ab12.domain.com. | _blah1.acm-validations.aws. |
| www.domain.com | _cd56.www.domain.com. | _blah2.acm-validations.aws. |
| api.domain.com | _yz78.api.domain.com. | _blah3.acm-validations.aws. |

#### DNS Host values
| AWS Identifier | Name (host) | Value (points to) |
|---|---|---|
| | _ab12     | _blah1.acm-validations.aws |
| www | _cd56.www | _blah2.acm-validations.aws |
| api | _yz78.api | _blah3.acm-validations.aws |

Add these CNAME records in your DNS provider.  
ACM will validate automatically within a few minutes and the certificate status will change to `ISSUED`.  
You'll see one of three statuses:
| Status | Meaning | Action |
|---|---|---|
| `ISSUED` | ✅ Ready to use | Move on to Phase 8 |
| `PENDING_VALIDATION` | Waiting for DNS records | Add the CNAME validation records to your DNS |
| `FAILED` | Something went wrong | Delete and recreate |
```bash
aws acm list-certificates \
  --region $AWS_REGION \
  --query 'CertificateSummaryList[*].[DomainName,Status,CertificateArn]' \
  --output table

# -----------------------------------------------------------------------------------------------
# |                                    ListCertificates                                         |
# +----------------+---------+------------------------------------------------------------------+
# |  domain.com    |  ISSUED |  arn:aws:acm:xx-xxxx-1:99999999:certificate/xxx-yy-yy-yy-zzzzz   |
# |  api.domain.com|  ISSUED |  arn:aws:acm:xx-xxxx-1:99999999:certificate/qqq-ff-ff-ff-yyyyy   |
# +----------------+---------+------------------------------------------------------------------+
```
## Phase 8 — S3 Bucket and Frontend
Before running the S3 commands you need to update one line in index.html first — the `PROXY_BASE_URL` needs to point to your API domain instead of localhost:
```bash
# /**  JavaScript in public/s3.html (see sed script below) **/
# // Change this line:
const PROXY_BASE_URL = 'http://localhost:3000';
# // To:
const PROXY_BASE_URL = 'https:/[API_URL]';
```
```bash
# Update public/index.html
sed "s/http:\/\/localhost:3000/https:\/\/$API_DOMAIN_NAME/g" $INDEX_HTML >$S3_INDEX_HTML

# Create the bucket
aws s3 mb s3://$S3_FRONTEND --region $AWS_REGION

# Block all public access — CloudFront handles access, not S3 directly
aws s3api put-public-access-block \
  --bucket $S3_FRONTEND \
  --public-access-block-configuration \
  "BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true"

# Upload the frontend
aws s3 cp ~/$APP_NAME/$APP_BACKEND_DIRECTORY/$S3_INDEX_HTML \
  s3://$S3_FRONTEND/index.html

# Confirm it uploaded
aws s3 ls s3://$S3_FRONTEND
```

## Phase 9 — CloudFront Distributions
```bash
FRONTEND_CERT_ARN=$(aws acm list-certificates --region $AWS_REGION --query "CertificateSummaryList[?DomainName=='$DOMAIN_NAME'].CertificateArn" --output text)
API_CERT_ARN=$(aws acm list-certificates --region $AWS_REGION --query "CertificateSummaryList[?DomainName=='$API_DOMAIN_NAME'].CertificateArn" --output text)
echo "Account ID:       $ACCOUNT_ID"
echo "API ID:           $API_ID"
echo "Frontend Cert:    $FRONTEND_CERT_ARN"
echo "API Cert:         $API_CERT_ARN"
```
### Origin Access Control (OAC):
```bash
OAC_ID=$(aws cloudfront create-origin-access-control \
  --origin-access-control-config '{"Name":"'$APP_ORIGIN_ACCESS_CONTROL'","OriginAccessControlOriginType":"s3","SigningBehavior":"always","SigningProtocol":"sigv4","Description":"'$OAC_DESCRIPTION'"}' \
  --query 'OriginAccessControl.Id' \
  --output text)
```
### Create two distributions — one for the frontend, one for the API.  
- In the AWS Console → CloudFront → Create distribution:  
#### **Distribution 1** — Frontend (domain.com):

- Origin: your S3 bucket (use Origin Access Control)
- Alternate domain names: `domain.com`, `www.domain.com`
- SSL certificate: select the ACM cert for domain.com
- Default root object: `index.html`
```bash
CLOUDFRONT_FRONTEND_DISTRIBUTION_ID=$(aws cloudfront create-distribution \
  --distribution-config '{
    "CallerReference": "'$CLOUDFRONT_FRONTEND_REFERENCE'-'$(date +%s)'",
    "Aliases": {
      "Quantity": 2,
      "Items": ["'$DOMAIN_NAME'", "'$WWW_DOMAIN_NAME'"]
    },
    "DefaultRootObject": "'$ROOT_WEB_PAGE'",
    "Origins": {
      "Quantity": 1,
      "Items": [{
        "Id": "'$CLOUDFRONT_S3_ID'",
        "DomainName": "'$S3_FRONTEND'.s3.'$AWS_REGION'.amazonaws.com",
        "S3OriginConfig": {"OriginAccessIdentity": ""},
        "OriginAccessControlId": "'$OAC_ID'"
      }]
    },
    "DefaultCacheBehavior": {
      "TargetOriginId": "'$CLOUDFRONT_S3_ID'",
      "ViewerProtocolPolicy": "redirect-to-https",
      "CachePolicyId": "658327ea-f89d-4fab-a63d-7e88639e58f6",
      "AllowedMethods": {
        "Quantity": 2,
        "Items": ["GET", "HEAD"]
      }
    },
    "ViewerCertificate": {
      "ACMCertificateArn": "'$FRONTEND_CERT_ARN'",
      "SSLSupportMethod": "sni-only",
      "MinimumProtocolVersion": "TLSv1.2_2021"
    },
    "HttpVersion": "http2",
    "Enabled": true,
    "Comment": "'$CLOUDFRONT_FRONTEND_DESCRIPTION'"
  }' \
  --query 'Distribution.[Id,DomainName]' \
  --output text)

echo "Frontend Distribution: $CLOUDFRONT_FRONTEND_DISTRIBUTION_ID"
```
#### **Distribution 2** — API (api.domain.com):

- Origin: your API Gateway URL (`abc123def.execute-api.xx-xxx-1.amazonaws.com`)
- Alternate domain names: api.domain.com
- SSL certificate: select the ACM cert for `api.domain.com`
- Cache policy: CachingDisabled (API responses must not be cached)
- Allowed HTTP methods: `GET`, `HEAD`, `OPTIONS`, `PUT`, `POST`, `PATCH`, `DELETE`
```bash
API_ORIGIN="$API_ID.execute-api.$AWS_REGION.amazonaws.com"

CLOUDFRONT_API_DISTRIBUTION_ID=$(aws cloudfront create-distribution \
  --distribution-config '{
    "CallerReference": "'$APP_API'-'$(date +%s)'",
    "Aliases": {
      "Quantity": 1,
      "Items": ["'$API_DOMAIN_NAME'"]
    },
    "Origins": {
      "Quantity": 1,
      "Items": [{
        "Id": "'$CLOUDFRONT_APPGW_ID'",
        "DomainName": "'$API_ORIGIN'",
        "CustomOriginConfig": {
          "HTTPPort": 80,
          "HTTPSPort": 443,
          "OriginProtocolPolicy": "https-only",
          "OriginSslProtocols": {
            "Quantity": 1,
            "Items": ["TLSv1.2"]
          }
        }
      }]
    },
    "DefaultCacheBehavior": {
      "TargetOriginId": "'$CLOUDFRONT_APPGW_ID'",
      "ViewerProtocolPolicy": "https-only",
      "CachePolicyId": "4135ea2d-6df8-44a3-9df3-4b5a84be39ad",
      "OriginRequestPolicyId": "b689b0a8-53d0-40ab-baf2-68738e2966ac",
      "AllowedMethods": {
        "Quantity": 7,
        "Items": ["GET","HEAD","OPTIONS","PUT","POST","PATCH","DELETE"],
        "CachedMethods": {
          "Quantity": 2,
          "Items": ["GET","HEAD"]
        }
      }
    },
    "ViewerCertificate": {
      "ACMCertificateArn": "'$API_CERT_ARN'",
      "SSLSupportMethod": "sni-only",
      "MinimumProtocolVersion": "TLSv1.2_2021"
    },
    "HttpVersion": "http2",
    "Enabled": true,
    "Comment": "'$CLOUDFRONT_API_DESCRIPTION'"
  }' \
  --query 'Distribution.[Id,DomainName]' \
  --output text)

echo "API Distribution: $CLOUDFRONT_API_DISTRIBUTION_ID"
```
Each distribution gives you a `xxxx.cloudfront.net` domain name.
### Apply S3 Bucket Policy for the Frontend
```bash
aws s3api put-bucket-policy \
  --bucket $S3_FRONTEND \
  --policy '{
    "Version": "2012-10-17",
    "Statement": [{
      "Effect": "Allow",
      "Principal": {
        "Service": "cloudfront.amazonaws.com"
      },
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::'$S3_FRONTEND'/*",
      "Condition": {
        "StringEquals": {
          "AWS:SourceArn": "arn:aws:cloudfront::'$ACCOUNT_ID':distribution/'$CLOUDFRONT_FRONTEND_DISTRIBUTION_ID'"
        }
      }
    }]
  }'
# No output means success. Then wait for both distributions to fully deploy:
echo "Waiting for frontend distribution to deploy..."
aws cloudfront wait distribution-deployed --id $CLOUDFRONT_FRONTEND_DISTRIBUTION_ID

echo "Waiting for API distribution to deploy..."
aws cloudfront wait distribution-deployed --id $CLOUDFRONT_API_DISTRIBUTION_ID

echo "Both distributions ready."
```

## Phase 10 — DNS
Add these records at your DNS provider:  
| Type | Name | Value |
|---|---|---|
CNAME | `domain.com` | `xxxx.cloudfront.net` (frontend distribution)
CNAME | `www` | `xxxx.cloudfront.net` (same)
CNAME | `api` | `yyyy.cloudfront.net` (API distribution)

| Name | Points To |
|---|---|
| www | d321xxx.cloudfront.net |
| api | d654yyy.cloudfront.net |

```bash
# Check www resolves to CloudFront
dig CNAME $WWW_DOMAIN_NAME

# Check api resolves to CloudFront
dig CNAME $API_DOMAIN_NAME

# Check apex domain
dig $DOMAIN_NAME

# Test the API
curl https://$API_DOMAIN_NAME/health

# Test the frontend
curl -I https://$WWW_DOMAIN_NAME
```
### DNS propagation typically takes 5–30 minutes. Then test:
```bash
# Should return your index.html
curl https://$DOMAIN_NAME

# Should return {"status":"ok",...}
curl https://$API_DOMAIN_NAME/health
```
## Troubleshooting
```bash
# invalidate CloudFront cache 
aws cloudfront create-invalidation \
  --distribution-id $CLOUDFRONT_FRONTEND_DISTRIBUTION_ID \
  --paths "/*"

# confirm
aws cloudfront list-invalidations \
  --distribution-id $CLOUDFRONT_FRONTEND_DISTRIBUTION_ID \
  --query 'InvalidationList.Items[0].[Status,CreateTime]' \
  --output text

# check const PROXY_BASE_URL = 'https://api.domain.com';
curl -s https://$WWW_DOMAIN_NAME | grep PROXY_BASE_URL

# Check your current API Gateway CORS configuration:
aws apigatewayv2 get-api \
  --api-id $API_ID \
  --region $AWS_REGION \
  --query 'CorsConfiguration'

aws lambda get-function-configuration \
  --function-name $LAMBDA_FUNCTION_NAME \
  --region $AWS_REGION \
  --query 'Environment.Variables.ALLOWED_ORIGINS'

# That explains the CORS error precisely. Two things are missing:
# API Gateway has no CORS configuration at all
# Lambda ALLOWED_ORIGINS is blank
```
#### Fix part 1 — Set CORS on API Gateway
```bash
aws apigatewayv2 update-api \
  --api-id $API_ID \
  --region $AWS_REGION \
  --cors-configuration '{"AllowOrigins":["'$MAJIKL_COM_FQDN'"],"AllowMethods":["POST","GET","OPTIONS"],"AllowHeaders":["Content-Type","Authorization"],"MaxAge":300}'
```
#### Fix part 2 — Set ALLOWED_ORIGINS on Lambda.
```bash
# First retrieve your existing env vars so nothing gets lost:
aws lambda get-function-configuration \
  --function-name $LAMBDA_FUNCTION_NAME \
  --region $AWS_REGION \
  --query 'Environment.Variables'

# Copy all the values returned, then update adding ALLOWED_ORIGINS:
aws lambda update-function-configuration \
  --function-name $LAMBDA_FUNCTION_NAME \
  --region $AWS_REGION \
  --environment "Variables={
    ANTHROPIC_API_KEY_ENCRYPTED=$ANTHROPIC_API_KEY_ENCRYPTED,
    ENCRYPTION_SECRET=$ENCRYPTION_SECRET,
    AUTH_USERNAME=$AUTH_USERNAME,
    PASSWORD_HASH=$PASSWORD_HASH,
    JWT_SECRET=$JWT_SECRET,
    JWT_EXPIRES_IN=$JWT_EXPIRES_IN,
    ALLOWED_ORIGINS=$MAJIKL_COM_FQDN
  }"

# wait
aws lambda wait function-updated \
  --function-name $LAMBDA_FUNCTION_NAME \
  $AWS_REGION

# Test the preflight
curl -X OPTIONS https://$API_DOMAIN_NAME/api/login \
  -H "Origin: $MAJIKL_COM_FQDN" \
  -H "Access-Control-Request-Method: POST" \
  -H "Access-Control-Request-Headers: Content-Type" \
  -v 2>&1 | grep -i "access-control"

aws apigatewayv2 get-api   --api-id $API_ID   $AWS_REGION   --query 'CorsConfiguration'

# The preflight gets HTTP/2 204 which is correct — but there are no access-control-* headers in the response. API Gateway is handling the OPTIONS request but CloudFront is stripping the CORS headers before they reach the browser.
```
#### Step 1 — Create a CORS response headers policy
```bash
# The fix is to add a CloudFront response headers policy to the API distribution:
POLICY_ID=$(aws cloudfront create-response-headers-policy \
  --response-headers-policy-config '{
    "Name": "'$CORS_POLICY'",
    "CorsConfig": {
      "AccessControlAllowOrigins": {
        "Quantity": 1,
        "Items": ["https://'$WWW_DOMAIN_NAME'"]
      },
      "AccessControlAllowHeaders": {
        "Quantity": 2,
        "Items": ["Content-Type", "Authorization"]
      },
      "AccessControlAllowMethods": {
        "Quantity": 3,
        "Items": ["GET", "POST", "OPTIONS"]
      },
      "AccessControlAllowCredentials": false,
      "AccessControlMaxAgeSec": 300,
      "OriginOverride": true
    }
  }' \
  --query 'ResponseHeadersPolicy.Id' \
  --output text)

echo "Policy ID: $POLICY_ID"
```
#### Step 2 — Get the current API distribution config:
```bash
aws cloudfront get-distribution-config \
  --id $CLOUDFRONT_API_DISTRIBUTION_ID \
  --output json > /tmp/api-dist-config.json

cat /tmp/api-dist-config.json

# Add the ResponseHeadersPolicyId to the config
cat /tmp/api-dist-config.json | python3 -c "
import json, sys
config = json.load(sys.stdin)
config['DistributionConfig']['DefaultCacheBehavior']['ResponseHeadersPolicyId'] = '$POLICY_ID'
print(json.dumps(config['DistributionConfig']))
" > /tmp/api-dist-config-updated.json

# Verify the change looks correct
cat /tmp/api-dist-config-updated.json | python3 -c "
import json, sys
config = json.load(sys.stdin)
print('ResponseHeadersPolicyId:', config['DefaultCacheBehavior'].get('ResponseHeadersPolicyId', 'NOT SET'))
"
# If that prints your Policy ID correctly, apply the update:
## Note the nested ETag lookup - etag changes with every distribution update
aws cloudfront update-distribution \
  --id $CLOUDFRONT_API_DISTRIBUTION_ID \
  --if-match $(aws cloudfront get-distribution-config \
  --id $CLOUDFRONT_API_DISTRIBUTION_ID \
  --region $AWS_REGION \
  --query 'ETag' \
  --output text) \
  --distribution-config file:///tmp/api-dist-config-updated.json

# wait
aws cloudfront wait distribution-deployed --id $CLOUDFRONT_API_DISTRIBUTION_ID

# Then retest the preflight:
curl -X OPTIONS https://$API_DOMAIN_NAME/api/login \
  -H "Origin: https://$WWW_DOMAIN_NAME" \
  -H "Access-Control-Request-Method: POST" \
  -H "Access-Control-Request-Headers: Content-Type" \
  -v 2>&1 | grep -i "access-control"
```
## Future Deployments
### Updating the Lambda  
```bash
# When you change server.js

# Disable AWS pager so output goes to stdout
export AWS_PAGER=""
cd ~/$APP_NAME/$APP_BACKEND_DIRECTORY
ZIP_EXCLUDE=(
  -x "*nogit*"
  -x "*.git*"
  -x "*.log"
  -x "*.zip"
  -x "public/*"
  -x ".DS_Store"
  -x "Dockerfile"
  -x "create-password-hash.js"
  -x "encrypt-key.js"
  -x "create-user.js"
  -x "encrypt-key.js"
  -x "README*"
  -x ".env*"
  -x "*.sh"
)

rm -rf node_modules/
rm -rf ./$PACKAGE
npm ci

## Check zip contents w/o node_modules
zip -r -sf $PACKAGE . "${ZIP_EXCLUDE[@]}" \
  -x "node_modules/*"

# zip contents
zip -r $PACKAGE . "${ZIP_EXCLUDE[@]}"

aws lambda update-function-configuration \
  --function-name $LAMBDA_FUNCTION_NAME \
  --runtime $NODEJS_VERSION \
  --region $AWS_REGION
  
aws lambda update-function-code \
  --function-name $LAMBDA_FUNCTION_NAME \
  --zip-file fileb://$PACKAGE \
  --region $AWS_REGION \
  --publish
```

### Updating Web (static) Content
```bash
# Changed web content
cd ~/$APP_NAME/$APP_BACKEND_DIRECTORY

# Copy index to S3 index
sed "s|$DEV_API_URL|$S3_PRODUCTION_API_URL|" $INDEX_HTML >$S3_INDEX_HTML
# Verify
grep "$S3_PRODUCTION_API_URL" "$S3_INDEX_HTML"

# Disable AWS pager so output goes to stdout
export AWS_PAGER=""
# Upload to S3
aws s3 cp ~/Essence/luminary-backend/$S3_INDEX_HTML \
  s3://$S3_FRONTEND/$ROOT_WEB_PAGE

# Invalidate CloudFront cache
aws cloudfront create-invalidation \
  --distribution-id $CLOUDFRONT_FRONTEND_DISTRIBUTION_ID \
  --paths "/*"

# Verify
aws cloudfront list-invalidations \
  --distribution-id $CLOUDFRONT_FRONTEND_DISTRIBUTION_ID \
  --query 'InvalidationList.Items[0].[Status,CreateTime]' \
  --output text

aws logs tail /aws/lambda/$LAMBDA_FUNCTION_NAME \
  --region us-east-1 \
  --since 15m
