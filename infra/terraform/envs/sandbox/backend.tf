terraform {
  backend "s3" {
    bucket              = "maf-sandbox-terraform-state"
    key                 = "sandbox/terraform.tfstate"
    region              = "us-east-1"
    encrypt             = true
    allowed_account_ids = ["000000000000"]
  }
}
