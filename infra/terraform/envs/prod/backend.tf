terraform {
  backend "s3" {
    bucket              = "maf-prod-terraform-state"
    key                 = "prod/terraform.tfstate"
    region              = "us-east-1"
    encrypt             = true
    allowed_account_ids = ["000000000002"]
  }
}
