package example;

public final class StaticReader implements Reader<String> {
    private final String value;

    public StaticReader(String value) {
        this.value = value;
    }

    @Override
    public String read() {
        return value;
    }
}
