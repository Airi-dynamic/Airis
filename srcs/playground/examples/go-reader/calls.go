// SPDX-License-Identifier: MIT
package reader

// Compose exercises frozen cross-file calls and parameter hints.
func Compose() string {
	greeting := Greeting("中文😀")
	return Echo(greeting)
}

// Echo preserves a greeting without external dependencies.
func Echo(greeting string) string {
	return greeting
}
