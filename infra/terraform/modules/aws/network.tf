# RFC 0001 v1 omits VPC flow logs
#trivy:ignore:AVD-AWS-0178
resource "aws_vpc" "this" {
  cidr_block           = "10.42.0.0/16"
  enable_dns_support   = true
  enable_dns_hostnames = true
  tags                 = merge(local.tags, { Name = var.cluster_name })
}
resource "aws_internet_gateway" "this" {
  vpc_id = aws_vpc.this.id
  tags   = merge(local.tags, { Name = var.cluster_name })
}
resource "aws_subnet" "public" {
  vpc_id                  = aws_vpc.this.id
  cidr_block              = "10.42.1.0/24"
  availability_zone       = data.aws_availability_zones.available.names[0]
  map_public_ip_on_launch = false
  tags                    = merge(local.tags, { Name = "${var.cluster_name}-public" })
}
resource "aws_route_table" "public" {
  vpc_id = aws_vpc.this.id
  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.this.id
  }
  tags = merge(local.tags, { Name = "${var.cluster_name}-public" })
}
resource "aws_route_table_association" "public" {
  subnet_id      = aws_subnet.public.id
  route_table_id = aws_route_table.public.id
}
resource "aws_security_group" "node" {
  name        = "${var.cluster_name}-nodes"
  description = "k3s nodes: public web, admin SSH and API, node-to-node cluster ports"
  vpc_id      = aws_vpc.this.id
  tags        = merge(local.tags, { Name = "${var.cluster_name}-nodes" })
}
resource "aws_vpc_security_group_ingress_rule" "in" {
  for_each = merge(
    { http = { port = 80, proto = "tcp", cidr = "0.0.0.0/0", self = false }, https = { port = 443, proto = "tcp", cidr = "0.0.0.0/0", self = false } },
    { api = { port = 6443, proto = "tcp", cidr = null, self = true }, kubelet = { port = 10250, proto = "tcp", cidr = null, self = true }, flannel = { port = 8472, proto = "udp", cidr = null, self = true } },
    { for c in local.admin_cidrs : "ssh" => { port = 22, proto = "tcp", cidr = c, self = false } },
    { for c in local.admin_cidrs : "api-admin" => { port = 6443, proto = "tcp", cidr = c, self = false } },
  )
  security_group_id            = aws_security_group.node.id
  description                  = "k3s ${each.key}"
  ip_protocol                  = each.value.proto
  from_port                    = each.value.port
  to_port                      = each.value.port
  cidr_ipv4                    = each.value.cidr
  referenced_security_group_id = each.value.self ? aws_security_group.node.id : null
  tags                         = local.tags
}
# external: nodes must reach the internet to install k3s, pull images, and call AWS APIs; Trivy AWS-0104 flags any unrestricted egress
# trivy:ignore:AVD-AWS-0104
resource "aws_vpc_security_group_egress_rule" "all" {
  security_group_id = aws_security_group.node.id
  description       = "Outbound traffic for image pulls, package installs, and AWS APIs"
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
  tags              = local.tags
}
