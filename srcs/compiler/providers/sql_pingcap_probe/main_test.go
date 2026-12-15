package main

import (
	"testing"
)

func TestProbeReportsASTWithoutClaimingSemanticRoles(t *testing.T) {
	source := "CREATE TABLE `sample` (`id` int); INSERT INTO `sample` (`id`) VALUES (1);"
	rows := probe([]input{{File: "fixture.sql", Source: source}})
	if len(rows) != 1 || rows[0].File != "fixture.sql" || rows[0].Error != "" {
		t.Fatalf("unexpected probe result: %#v", rows)
	}
	if rows[0].Statements != 2 {
		t.Fatalf("incorrect statement count: %#v", rows[0])
	}
	if len(rows[0].Tables) != 1 || rows[0].Tables[0].Name != "sample" || len(rows[0].Tables[0].Columns) != 1 || rows[0].Tables[0].Columns[0] != "id" {
		t.Fatalf("missing CREATE TABLE declaration names: %#v", rows[0].Tables)
	}
	if rows[0].SHA256 == "" || len(rows[0].SHA256) != 64 {
		t.Fatalf("missing exact source digest: %#v", rows[0])
	}
}

func TestProbeKeepsMalformedMigrationRejected(t *testing.T) {
	rows := probe([]input{{File: "broken.sql", Source: "ALTER TABLE `sample` ADD COLUMN `a` int; ADD COLUMN `b` int;"}})
	if len(rows) != 1 || rows[0].Error == "" || rows[0].NodeTypes != nil {
		t.Fatalf("malformed input was accepted or partly indexed: %#v", rows)
	}
}
