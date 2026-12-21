from opengis_backend.operations.standard import run_cli


if __name__ == "__main__":
    run_cli("xy_table_to_point", input_flag="--input", output_flag="--output")
