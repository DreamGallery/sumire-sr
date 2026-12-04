CREATE TABLE "master_override_applied" (
	"table_name" text NOT NULL,
	"key_json" text NOT NULL,
	"kind" text NOT NULL,
	CONSTRAINT "master_override_applied_table_name_key_json_pk" PRIMARY KEY("table_name","key_json")
);
