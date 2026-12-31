data "external" "jwks" {
  program = ["bash", "${path.module}/jwks.sh"]
  query   = { public_key_pem = tls_private_key.service_account.public_key_pem }
}
resource "aws_s3_object" "oidc_discovery" {
  bucket        = aws_s3_bucket.this["oidc"].id
  key           = ".well-known/openid-configuration"
  content_type  = "application/json"
  cache_control = "max-age=300"
  content = jsonencode({
    issuer                                = local.oidc_issuer
    jwks_uri                              = "${local.oidc_issuer}/openid/v1/jwks"
    response_types_supported              = ["id_token"]
    subject_types_supported               = ["public"]
    id_token_signing_alg_values_supported = ["RS256"]
  })
  tags = local.tags
}
resource "aws_s3_object" "oidc_jwks" {
  bucket        = aws_s3_bucket.this["oidc"].id
  key           = "openid/v1/jwks"
  content_type  = "application/json"
  cache_control = "max-age=300"
  content       = data.external.jwks.result.jwks
  lifecycle {
    precondition {
      condition     = jsondecode(data.external.jwks.result.jwks).keys[0].kid == data.external.kid_check.result.kid
      error_message = "published JWKS kid must equal base64url(sha256(DER SPKI public key))"
    }
  }
  tags = local.tags
}
resource "aws_s3_bucket_policy" "oidc" {
  bucket = aws_s3_bucket.this["oidc"].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Sid = "PublicReadsIssuerDocuments", Effect = "Allow", Action = ["s3:GetObject"], Resource = ["${aws_s3_bucket.this["oidc"].arn}/.well-known/openid-configuration", "${aws_s3_bucket.this["oidc"].arn}/openid/v1/jwks"], Principal = "*" },
      { Sid = "DenyInsecureTransport", Effect = "Deny", Action = ["s3:*"], Resource = [aws_s3_bucket.this["oidc"].arn, "${aws_s3_bucket.this["oidc"].arn}/*"], Principal = "*", Condition = { Bool = { "aws:SecureTransport" = "false" } } },
    ]
  })
  depends_on = [aws_s3_bucket_public_access_block.oidc]
}
resource "aws_iam_openid_connect_provider" "cluster" {
  url            = local.oidc_issuer
  client_id_list = ["sts.amazonaws.com"]
  tags           = local.tags
  depends_on     = [aws_s3_object.oidc_discovery, aws_s3_object.oidc_jwks, aws_s3_bucket_policy.oidc]
  lifecycle { prevent_destroy = var.deletion_protection }
}
locals {
  issuer_host = aws_s3_bucket.this["oidc"].bucket_regional_domain_name
  data_arn    = aws_s3_bucket.this["data"].arn
  workload_trust = { for name in local.workloads : name => jsonencode({ Version = "2012-10-17", Statement = [{
    Effect = "Allow", Action = ["sts:AssumeRoleWithWebIdentity"], Principal = { Federated = aws_iam_openid_connect_provider.cluster.arn },
    Condition = { StringEquals = {
      "${local.issuer_host}:sub" = "system:serviceaccount:${local.namespace}:${name}"
      "${local.issuer_host}:aud" = "sts.amazonaws.com"
    } }
  }] }) }
  workload_policies = {
    api = jsonencode({ Version = "2012-10-17", Statement = [
      { Sid = "ListUploads", Effect = "Allow", Action = ["s3:ListBucket"], Resource = [local.data_arn], Condition = { StringLike = { "s3:prefix" = ["uploads/", "uploads/*"] } } },
      { Sid = "ReadWriteUploads", Effect = "Allow", Action = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload"], Resource = ["${local.data_arn}/uploads/*"] },
      { Sid = "DenyBackups", Effect = "Deny", Action = ["s3:*"], Resource = ["${local.data_arn}/backups", "${local.data_arn}/backups/*"] },
    ] })
    cnpg-backup = jsonencode({ Version = "2012-10-17", Statement = [
      { Sid = "ListBackups", Effect = "Allow", Action = ["s3:ListBucket", "s3:GetBucketLocation"], Resource = [local.data_arn], Condition = { StringLike = { "s3:prefix" = ["backups/", "backups/*"] } } },
      { Sid = "WriteBackups", Effect = "Allow", Action = ["s3:PutObject", "s3:GetObject", "s3:DeleteObject", "s3:AbortMultipartUpload", "s3:ListMultipartUploadParts"], Resource = ["${local.data_arn}/backups/*"] },
      { Sid = "DenyUploads", Effect = "Deny", Action = ["s3:*"], Resource = ["${local.data_arn}/uploads", "${local.data_arn}/uploads/*"] },
    ] })
  }
}
resource "aws_iam_role" "workload" {
  for_each           = toset(local.workloads)
  name               = "${var.cluster_name}-${each.key}"
  assume_role_policy = local.workload_trust[each.key]
  tags               = local.tags
}
resource "aws_iam_role_policy" "workload" {
  for_each = local.workload_policies
  name     = each.key
  role     = aws_iam_role.workload[each.key].id
  policy   = each.value
}
resource "aws_iam_role" "node" {
  name = "${var.cluster_name}-node"
  assume_role_policy = jsonencode({ Version = "2012-10-17", Statement = [{
    Effect = "Allow", Action = ["sts:AssumeRole"], Principal = { Service = "ec2.amazonaws.com" }
  }] })
  tags = local.tags
}
resource "aws_iam_instance_profile" "node" {
  name = "${var.cluster_name}-node"
  role = aws_iam_role.node.name
  tags = local.tags
}
data "external" "kid_check" {
  program = ["bash", "${path.module}/kid-check.sh"]
  query   = { public_key_pem = tls_private_key.service_account.public_key_pem }
}
