output "node_ip" { value = aws_eip.server.public_ip }

output "kubeconfig_command" {
  value = "ssh -o StrictHostKeyChecking=accept-new -L 6443:127.0.0.1:6443 ${local.ssh_user}@${aws_eip.server.public_ip} sudo cat /etc/rancher/k3s/k3s.yaml"
}
output "bucket" { value = aws_s3_bucket.this["data"].bucket }

output "cdn_domain" { value = aws_cloudfront_distribution.uploads.domain_name }

output "dns_name" { value = aws_route53_record.this.fqdn }

output "agent_ips" { value = aws_instance.agent[*].public_ip }

output "oidc_issuer_url" { value = local.oidc_issuer }

output "workload_identities" {
  value = { for name, role in aws_iam_role.workload : name => role.arn }
}
