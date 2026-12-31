variable "region" { type = string }

variable "size" {
  type = string
  validation {
    condition     = contains(["small", "medium", "large"], var.size)
    error_message = "size must be small, medium, or large."
  }
}
variable "arch" {
  type = string
  validation {
    condition     = contains(["arm64", "amd64"], var.arch)
    error_message = "arch must be arm64 or amd64."
  }
}
variable "ssh_public_keys" { type = list(string) }

variable "dns_zone" { type = string }

variable "dns_name" {
  type    = string
  default = null
}
variable "cluster_name" {
  type    = string
  default = "k3s"
}
variable "environment" {
  type    = string
  default = "prod"
  validation {
    condition     = contains(["sandbox", "preprod", "prod"], var.environment)
    error_message = "environment must be sandbox, preprod, or prod."
  }
}
variable "node_count" {
  type    = number
  default = 1
  validation {
    condition     = var.node_count >= 1 && floor(var.node_count) == var.node_count
    error_message = "node_count must be a whole number of at least 1."
  }
}
variable "admin_cidr" {
  type    = string
  default = null
  validation {
    condition = var.admin_cidr == null ? true : (
      can(cidrnetmask(var.admin_cidr)) &&
      !contains(["0.0.0.0/0", "::/0"], var.admin_cidr) &&
      tonumber(split("/", var.admin_cidr)[1]) > 0
    )
    error_message = "admin_cidr must be an IPv4 CIDR that does not allow the entire internet."
  }
}
variable "k3s_version" {
  type    = string
  default = "v1.33.13+k3s1"
  validation {
    condition     = can(regex("^v[0-9]+\\.[0-9]+\\.[0-9]+\\+k3s[0-9]+$", var.k3s_version))
    error_message = "k3s_version must be an exact k3s release, such as v1.33.13+k3s1."
  }
}
variable "ttl_hours" {
  type    = number
  default = null
}
variable "bucket_name" {
  type    = string
  default = null
}
variable "oidc_bucket_name" {
  type    = string
  default = null
}
variable "deletion_protection" {
  type    = bool
  default = true
}
