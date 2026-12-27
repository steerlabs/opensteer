//go:build !darwin

package main

import "errors"

func cloneDirectory(_, _ string) error { return errors.ErrUnsupported }
