mock_provider "aws" {
  mock_data "aws_availability_zones" { defaults = { names = ["mock-1a"] } }
  mock_data "aws_ssm_parameter" { defaults = { value = "ami-0123456789abcdef0" } }
  mock_data "aws_route53_zone" { defaults = { zone_id = "Z0123456789" } }
  mock_resource "aws_cloudfront_distribution" {
    defaults = { arn = "arn:aws:cloudfront::123456789012:distribution/MOCK", domain_name = "mock.cloudfront.net" }
  }
  mock_resource "aws_s3_bucket" { defaults = { arn = "arn:aws:s3:::mock-bucket" } }
}
variables {
  region              = "us-east-1"
  size                = "small"
  arch                = "arm64"
  ssh_public_keys     = ["ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleKeyForContractTest admin"]
  dns_zone            = "example.com"
  deletion_protection = false
  admin_cidr          = "203.0.113.0/24"
}
run "contract_parity" {
  command = plan
  assert {
    condition     = toset([for m in regexall("variable \"([a-z0-9_]+)\"", file("variables.tf")) : m[0]]) == toset(keys(yamldecode(file("../../contract/contract.yaml")).inputs)) && var.region != null
    error_message = "variables.tf must declare exactly the contract inputs"
  }
  assert {
    condition     = toset([for m in regexall("output \"([a-z0-9_]+)\"", file("outputs.tf")) : m[0]]) == toset(keys(yamldecode(file("../../contract/contract.yaml")).outputs)) && var.region != null
    error_message = "outputs.tf must declare exactly the contract outputs, with none missing and none extra"
  }
}
run "defaults_and_imds" {
  command = apply
  assert {
    condition     = aws_instance.server.metadata_options[0].http_tokens == "required" && aws_instance.server.metadata_options[0].http_put_response_hop_limit == 1
    error_message = "server must require IMDSv2 tokens with hop limit 1"
  }
  assert {
    condition     = aws_instance.server.root_block_device[0].encrypted && length(aws_instance.agent) == 0
    error_message = "server root volume must be encrypted and default node_count must create only the server"
  }
  assert {
    condition     = alltrue([aws_s3_bucket_public_access_block.data.block_public_acls, aws_s3_bucket_public_access_block.data.block_public_policy, aws_s3_bucket_public_access_block.data.ignore_public_acls, aws_s3_bucket_public_access_block.data.restrict_public_buckets])
    error_message = "data bucket must block all public access"
  }
  assert {
    condition     = alltrue([for rule in aws_s3_bucket_server_side_encryption_configuration.this["data"].rule : alltrue([for d in rule.apply_server_side_encryption_by_default : d.sse_algorithm == "AES256"])])
    error_message = "data bucket must encrypt at rest"
  }
}
run "two_nodes" {
  command = apply
  variables { node_count = 2 }
  assert {
    condition     = aws_instance.server.tags.role == "server" && length(aws_instance.agent) == 1 && aws_instance.agent[0].tags.role == "agent"
    error_message = "node_count = 2 must create 1 server and 1 agent"
  }
  assert {
    condition     = aws_instance.agent[0].metadata_options[0].http_tokens == "required" && aws_instance.agent[0].metadata_options[0].http_put_response_hop_limit == 1
    error_message = "agent must require IMDSv2 with hop limit 1"
  }
}
run "security_group" {
  command = plan
  assert {
    condition     = alltrue([for rule in { for k in ["http", "https"] : k => aws_vpc_security_group_ingress_rule.in[k] } : rule.cidr_ipv4 == "0.0.0.0/0"]) && toset([for rule in { for k in ["http", "https"] : k => aws_vpc_security_group_ingress_rule.in[k] } : rule.from_port]) == toset([80, 443])
    error_message = "public web must expose TCP 80 and 443"
  }
  assert {
    condition     = alltrue([for rule in concat([aws_vpc_security_group_ingress_rule.in["api"], aws_vpc_security_group_ingress_rule.in["kubelet"]], [aws_vpc_security_group_ingress_rule.in["flannel"]]) : rule.referenced_security_group_id == aws_security_group.node.id && rule.cidr_ipv4 == null]) && toset(concat([aws_vpc_security_group_ingress_rule.in["api"].from_port, aws_vpc_security_group_ingress_rule.in["kubelet"].from_port], [aws_vpc_security_group_ingress_rule.in["flannel"].from_port])) == toset([6443, 10250, 8472])
    error_message = "cluster ports 6443, 10250, and 8472 must be limited to the node security group"
  }
  assert {
    condition     = length([for rule in concat(values({ for k in ["http", "https"] : k => aws_vpc_security_group_ingress_rule.in[k] }), try([aws_vpc_security_group_ingress_rule.in["ssh"]], []), try([aws_vpc_security_group_ingress_rule.in["api-admin"]], [])) : rule if contains([5432, 7233, 8015], rule.from_port) || (contains([22, 6443], rule.from_port) && rule.cidr_ipv4 == "0.0.0.0/0")]) == 0 && length(try([aws_vpc_security_group_ingress_rule.in["ssh"]], [])) == 1 && try([aws_vpc_security_group_ingress_rule.in["ssh"]], [])[0].cidr_ipv4 == "203.0.113.0/24"
    error_message = "security group must not expose ClusterIP ports, public SSH, or public Kubernetes API, and SSH must be limited to admin_cidr"
  }
}
run "iam_trust" {
  command = apply
  assert {
    condition = alltrue([for name in ["api", "cnpg-backup", "worker"] :
      jsondecode(aws_iam_role.workload[name].assume_role_policy).Statement[0].Condition.StringEquals["${aws_s3_bucket.this["oidc"].bucket_regional_domain_name}:sub"] == "system:serviceaccount:default:${name}" &&
      jsondecode(aws_iam_role.workload[name].assume_role_policy).Statement[0].Condition.StringEquals["${aws_s3_bucket.this["oidc"].bucket_regional_domain_name}:aud"] == "sts.amazonaws.com" &&
      !strcontains(aws_iam_role.workload[name].assume_role_policy, "*") &&
      !can(jsondecode(aws_iam_role.workload[name].assume_role_policy).Statement[0].Condition.StringLike)
    ])
    error_message = "workload trust policies must pin sub and aud with StringEquals and no wildcards"
  }
}
run "rejects_open_admin_cidr" {
  command = plan
  variables { admin_cidr = "0.0.0.0/0" }
  expect_failures = [var.admin_cidr]
}
run "rejects_bad_arch" {
  command = plan
  variables { arch = "sparc" }
  expect_failures = [var.arch]
}
run "cnpg_backup_policy" {
  command = apply
  assert {
    condition = alltrue([
      for action in ["s3:PutObject", "s3:GetObject", "s3:DeleteObject"] :
      length([for st in jsondecode(aws_iam_role_policy.workload["cnpg-backup"].policy).Statement : st if st.Effect == "Allow" && contains(st.Action, action) && contains(st.Resource, "${aws_s3_bucket.this["data"].arn}/backups/*")]) > 0
    ]) && length([for st in jsondecode(aws_iam_role_policy.workload["cnpg-backup"].policy).Statement : st if st.Effect == "Allow" && contains(st.Action, "s3:ListBucket") && contains(st.Resource, aws_s3_bucket.this["data"].arn)]) > 0
    error_message = "cnpg-backup must allow s3:PutObject, s3:GetObject, and s3:DeleteObject on backups/* and s3:ListBucket on the bucket"
  }
}
run "jwks_kid" {
  command = apply
  assert {
    condition     = alltrue([for k in ["kty", "use", "alg", "kid", "n", "e"] : contains(keys(jsondecode(aws_s3_object.oidc_jwks.content).keys[0]), k)]) && jsondecode(aws_s3_object.oidc_jwks.content).keys[0].kty == "RSA" && jsondecode(aws_s3_object.oidc_jwks.content).keys[0].alg == "RS256"
    error_message = "published JWKS key must include kty, use, alg, kid, n, and e"
  }
  assert {
    condition     = can(regex("^[A-Za-z0-9_-]{43}$", jsondecode(aws_s3_object.oidc_jwks.content).keys[0].kid)) && jsondecode(data.external.jwks_fixture.result.jwks).keys[0].kid == "o1jBTFpOgqwZsxqKircpl9Sv9kwDJYIL9Tk_F-clbHs"
    error_message = "jwks.sh must emit the known kube-apiserver kid for the fixture public key"
  }
}
