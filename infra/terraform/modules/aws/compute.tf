locals {
  cloud_init_template = "${path.module}/../../contract/cloud-init.yaml.tftpl"
  server_cloud_init = templatefile(local.cloud_init_template, {
    role            = "server"
    k3s_version     = var.k3s_version
    k3s_token       = random_password.k3s_token.result
    server_url      = null
    oidc_issuer_url = local.oidc_issuer
    tls_sans        = [local.dns_name]
  })
  agent_cloud_init = templatefile(local.cloud_init_template, {
    role            = "agent"
    k3s_version     = var.k3s_version
    k3s_token       = random_password.k3s_token.result
    server_url      = "https://${aws_instance.server.private_ip}:6443"
    oidc_issuer_url = null
    tls_sans        = []
  })
  signing_key_config = join("\n", [
    "#cloud-config",
    "write_files:",
    "  - path: /etc/rancher/k3s/service-account.key",
    "    owner: root:root",
    "    permissions: \"0600\"",
    "    content: ${jsonencode(tls_private_key.service_account.private_key_pem)}",
    "  - path: /etc/rancher/k3s/service-account.pub",
    "    owner: root:root",
    "    permissions: \"0644\"",
    "    content: ${jsonencode(tls_private_key.service_account.public_key_pem)}",
    "  - path: /etc/rancher/k3s/config.yaml.d/05-signing-key.yaml",
    "    owner: root:root",
    "    permissions: \"0600\"",
    "    content: |",
    "      kube-apiserver-arg+:",
    "        - \"service-account-signing-key-file=/etc/rancher/k3s/service-account.key\"",
    "        - \"service-account-key-file=/etc/rancher/k3s/service-account.pub\"",
  ])
}
resource "tls_private_key" "service_account" {
  algorithm = "RSA"
  rsa_bits  = 2048
}
resource "aws_instance" "server" {
  ami                         = data.aws_ssm_parameter.ubuntu.value
  instance_type               = local.instance_types[var.arch][var.size]
  subnet_id                   = aws_subnet.public.id
  vpc_security_group_ids      = [aws_security_group.node.id]
  iam_instance_profile        = aws_iam_instance_profile.node.name
  associate_public_ip_address = true
  user_data_base64 = base64encode(join("\n", concat(
    ["MIME-Version: 1.0", "Content-Type: multipart/mixed; boundary=\"CLOUDINIT\"", ""],
    ["--CLOUDINIT", "Content-Type: text/cloud-config", "", local.server_cloud_init],
    ["--CLOUDINIT", "Content-Type: text/cloud-config", "", local.signing_key_config],
    length(var.ssh_public_keys) == 0 ? [] : ["--CLOUDINIT", "Content-Type: text/cloud-config", "", local.ssh_keys_config],
    ["--CLOUDINIT--"],
  )))
  user_data_replace_on_change = true
  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }
  root_block_device {
    encrypted   = true
    volume_type = "gp3"
  }
  volume_tags = local.tags
  tags        = merge(local.tags, { Name = "${var.cluster_name}-server", role = "server" })
  lifecycle { create_before_destroy = true }
}
resource "aws_instance" "agent" {
  count                       = local.agent_count
  ami                         = data.aws_ssm_parameter.ubuntu.value
  instance_type               = local.instance_types[var.arch][var.size]
  subnet_id                   = aws_subnet.public.id
  vpc_security_group_ids      = [aws_security_group.node.id]
  iam_instance_profile        = aws_iam_instance_profile.node.name
  associate_public_ip_address = true
  user_data_base64 = base64encode(join("\n", concat(
    ["MIME-Version: 1.0", "Content-Type: multipart/mixed; boundary=\"CLOUDINIT\"", ""],
    ["--CLOUDINIT", "Content-Type: text/cloud-config", "", local.agent_cloud_init],
    length(var.ssh_public_keys) == 0 ? [] : ["--CLOUDINIT", "Content-Type: text/cloud-config", "", local.ssh_keys_config],
    ["--CLOUDINIT--"],
  )))
  user_data_replace_on_change = true
  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }
  root_block_device {
    encrypted   = true
    volume_type = "gp3"
  }
  volume_tags = local.tags
  tags        = merge(local.tags, { Name = "${var.cluster_name}-agent-${count.index + 1}", role = "agent" })
  lifecycle { create_before_destroy = true }
}
resource "aws_eip" "server" {
  domain   = "vpc"
  instance = aws_instance.server.id
  tags     = merge(local.tags, { Name = "${var.cluster_name}-server" })
}
resource "aws_route53_record" "this" {
  zone_id = data.aws_route53_zone.this.zone_id
  name    = local.dns_name
  type    = "A"
  ttl     = 60
  records = [aws_eip.server.public_ip]
  lifecycle { prevent_destroy = var.deletion_protection }
}
