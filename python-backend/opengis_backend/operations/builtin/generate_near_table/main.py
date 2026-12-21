from opengis_backend.operations.standard import run_cli


if __name__ == "__main__":
    run_cli("generate_near_table", input_flag="--input", output_flag="--output")
