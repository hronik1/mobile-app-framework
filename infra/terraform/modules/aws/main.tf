locals {
  dns_name    = coalesce(var.dns_name, var.dns_zone)
  agent_count = var.node_count - 1
  admin_cidrs = var.admin_cidr == null ? [] : [var.admin_cidr]
  ssh_user    = "ubuntu"
  name_suffix = random_id.suffix.hex
  bucket      = coalesce(var.bucket_name, "${var.cluster_name}-data-${local.name_suffix}")
  oidc_bucket = coalesce(var.oidc_bucket_name, "${var.cluster_name}-oidc-${local.name_suffix}")
  oidc_issuer = "https://${aws_s3_bucket.this["oidc"].bucket_regional_domain_name}"
  namespace   = "default"
  workloads   = ["api", "cnpg-backup", "worker"]
  instance_types = {
    arm64 = { small = "t4g.small", medium = "t4g.medium", large = "t4g.large" }
    amd64 = { small = "t3.small", medium = "t3.medium", large = "t3.large" }
  }
  tags = merge(
    {
      cluster     = var.cluster_name
      environment = var.environment
    },
    var.ttl_hours == null ? {} : { ttl_hours = tostring(var.ttl_hours) },
  )
  ssh_keys_config = length(var.ssh_public_keys) == 0 ? "" : join("\n", concat(
    ["#cloud-config", "ssh_authorized_keys:"],
    [for key in var.ssh_public_keys : "  - ${jsonencode(key)}"],
  ))
}
resource "random_id" "suffix" { byte_length = 4 }

resource "random_password" "k3s_token" {
  length  = 48
  special = false
}
data "aws_ssm_parameter" "ubuntu" {
  name = "/aws/service/canonical/ubuntu/server/24.04/stable/current/${var.arch}/hvm/ebs-gp3/ami-id"
}
data "aws_availability_zones" "available" { state = "available" }

data "aws_route53_zone" "this" {
  name         = var.dns_zone
  private_zone = false
}
