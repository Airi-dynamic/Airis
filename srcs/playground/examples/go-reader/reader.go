package reader

const DefaultName = "Airi"

func Greeting(name string) string {
	if name == "" {
		name = DefaultName
	}
	return "hello, " + name
}
