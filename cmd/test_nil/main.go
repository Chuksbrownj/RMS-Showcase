package main

import "fmt"

func main() {
	var a interface{} = nil
	if a != nil {
		_ = a.(string)
	} else {
		fmt.Println("a is nil, bypassed")
	}

	var b interface{} = (*string)(nil)
	if b != nil {
		fmt.Println("b is not nil, asserting...")
		_ = b.(string)
	}
}
