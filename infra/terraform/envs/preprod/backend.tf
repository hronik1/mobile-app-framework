terraform {
  backend "s3" {
    bucket              = "maf-preprod-terraform-state"
    key                 = "preprod/terraform.tfstate"
    region              = "us-east-1"
    encrypt             = true
    allowed_account_ids = ["000000000001"]
  }
}
