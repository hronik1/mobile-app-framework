locals {
  buckets = {
    data = local.bucket
    oidc = local.oidc_bucket
  }
}
# RFC 0001 v1 single-region budget omits access logging
#trivy:ignore:AVD-AWS-0089
resource "aws_s3_bucket" "this" {
  for_each      = local.buckets
  bucket        = each.value
  force_destroy = !var.deletion_protection
  tags          = merge(local.tags, { Name = each.value })
  lifecycle { prevent_destroy = var.deletion_protection }
}
resource "aws_s3_bucket_public_access_block" "data" {
  bucket                  = aws_s3_bucket.this["data"].id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}
# RFC 0001 IAM for pods on k3s: STS reads the issuer discovery document and JWKS from this bucket over public HTTPS
#trivy:ignore:AVD-AWS-0087
#trivy:ignore:AVD-AWS-0093
resource "aws_s3_bucket_public_access_block" "oidc" {
  bucket                  = aws_s3_bucket.this["oidc"].id
  block_public_acls       = true
  block_public_policy     = false
  ignore_public_acls      = true
  restrict_public_buckets = false
}
resource "aws_s3_bucket_versioning" "this" {
  for_each = local.buckets
  bucket   = aws_s3_bucket.this[each.key].id
  versioning_configuration { status = "Enabled" }
}
# RFC 0001 v1 single-region budget uses SSE-S3 instead of customer-managed keys
#trivy:ignore:AVD-AWS-0132
resource "aws_s3_bucket_server_side_encryption_configuration" "this" {
  for_each = local.buckets
  bucket   = aws_s3_bucket.this[each.key].id
  rule {
    apply_server_side_encryption_by_default { sse_algorithm = "AES256" }
  }
}
resource "aws_s3_bucket_ownership_controls" "this" {
  for_each = local.buckets
  bucket   = aws_s3_bucket.this[each.key].id
  rule { object_ownership = "BucketOwnerEnforced" }
}
resource "aws_cloudfront_origin_access_control" "uploads" {
  name                              = "${var.cluster_name}-uploads"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}
# RFC 0001 v1 single-region budget omits CloudFront access logging and WAF
#trivy:ignore:AVD-AWS-0010
#trivy:ignore:AVD-AWS-0011
resource "aws_cloudfront_distribution" "uploads" {
  enabled         = true
  is_ipv6_enabled = true
  comment         = "${var.cluster_name} uploads"
  price_class     = "PriceClass_100"
  tags            = merge(local.tags, { Name = "${var.cluster_name}-uploads" })
  origin {
    domain_name              = aws_s3_bucket.this["data"].bucket_regional_domain_name
    origin_id                = "uploads"
    origin_access_control_id = aws_cloudfront_origin_access_control.uploads.id
  }
  default_cache_behavior {
    target_origin_id       = "uploads"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD"]
    cached_methods         = ["GET", "HEAD"]
    compress               = true
    cache_policy_id        = data.aws_cloudfront_cache_policy.optimized.id
  }
  restrictions {
    geo_restriction { restriction_type = "none" }
  }
  viewer_certificate {
    cloudfront_default_certificate = true
    minimum_protocol_version       = "TLSv1.2_2021"
  }
}
data "aws_cloudfront_cache_policy" "optimized" { name = "Managed-CachingOptimized" }
resource "aws_s3_bucket_policy" "data" {
  bucket = aws_s3_bucket.this["data"].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Sid = "CloudFrontReadsUploads", Effect = "Allow", Action = ["s3:GetObject"], Resource = ["${aws_s3_bucket.this["data"].arn}/uploads/*"], Principal = { Service = "cloudfront.amazonaws.com" }, Condition = { StringEquals = { "AWS:SourceArn" = aws_cloudfront_distribution.uploads.arn } } },
      { Sid = "DenyInsecureTransport", Effect = "Deny", Action = ["s3:*"], Resource = [aws_s3_bucket.this["data"].arn, "${aws_s3_bucket.this["data"].arn}/*"], Principal = "*", Condition = { Bool = { "aws:SecureTransport" = "false" } } },
    ]
  })
}
