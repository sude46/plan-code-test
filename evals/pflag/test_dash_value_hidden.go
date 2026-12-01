package pflag

import "testing"

// 隐藏断言：需要取值的短选项必须接受以 '-' 开头的值；
// 只有带 NoOptDefVal 的短选项才把下一个 '-' token 当成新选项。
func TestHiddenShortRequiredFlagTakesDashPrefixedValue(t *testing.T) {
	t.Run("negative integer", func(t *testing.T) {
		f := NewFlagSet("hidden", ContinueOnError)
		value := f.IntP("number", "n", 0, "number")
		if err := f.Parse([]string{"-n", "-1"}); err != nil {
			t.Fatalf("-n -1 returned error: %v", err)
		}
		if got, want := *value, -1; got != want {
			t.Fatalf("-n -1 = %d, want %d", got, want)
		}
	})

	t.Run("dash-prefixed string", func(t *testing.T) {
		f := NewFlagSet("hidden", ContinueOnError)
		value := f.StringP("string", "s", "", "string")
		if err := f.Parse([]string{"-s", "-pattern"}); err != nil {
			t.Fatalf("-s -pattern returned error: %v", err)
		}
		if got, want := *value, "-pattern"; got != want {
			t.Fatalf("-s -pattern = %q, want %q", got, want)
		}
	})

	t.Run("missing required value still errors", func(t *testing.T) {
		f := NewFlagSet("hidden", ContinueOnError)
		f.IntP("number", "n", 0, "number")
		if err := f.Parse([]string{"-n"}); err == nil {
			t.Fatal("-n without a value should return an error")
		}
	})
}

func TestHiddenOptionalValueFlagStillTreatsDashAsNewFlag(t *testing.T) {
	f := NewFlagSet("hidden", ContinueOnError)
	verbose := f.BoolP("verbose", "v", false, "verbose")
	number := f.IntP("number", "n", 0, "number")
	if err := f.Parse([]string{"-v", "-n", "7"}); err != nil {
		t.Fatalf("-v -n 7 returned error: %v", err)
	}
	if !*verbose {
		t.Fatal("-v should be true")
	}
	if got, want := *number, 7; got != want {
		t.Fatalf("-n = %d, want %d", got, want)
	}
}
