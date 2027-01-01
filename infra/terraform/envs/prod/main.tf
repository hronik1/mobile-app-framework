module "aws" {
  source = "../../modules/aws"

  region              = var.region
  size                = var.size
  arch                = var.arch
  ssh_public_keys     = var.ssh_public_keys
  dns_zone            = var.dns_zone
  dns_name            = var.dns_name
  cluster_name        = var.cluster_name
  environment         = var.environment
  node_count          = var.node_count
  admin_cidr          = var.admin_cidr
  k3s_version         = var.k3s_version
  ttl_hours           = var.ttl_hours
  bucket_name         = var.bucket_name
  oidc_bucket_name    = var.oidc_bucket_name
  deletion_protection = var.environment != "sandbox"
}
