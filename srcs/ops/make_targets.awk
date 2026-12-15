# Annotations own public goals; unannotated leaf recipes stay callable but out of help.

/^[A-Za-z_][A-Za-z0-9_.-]*:.*## (blog|build|publish|quality|authoring|projects|maintenance) / {
	split($0, columns, "## ")
	split(columns[1], rule, ":")
	split(columns[2], annotation, " ")
	name = rule[1]
	group = annotation[1]
	if (name in descriptions) {
		printf("duplicate public Make target: %s\n", name) > "/dev/stderr"
		invalid = 1
		next
	}
	descriptions[name] = substr(columns[2], length(group) + 2)
	groups[name] = group
	names[++count] = name
	if (group == "blog") {
		blogNames[++blogCount] = name
	}
}

END {
	for (i = 2; i <= count; i++) {
		name = names[i]
		j = i - 1
		while (j >= 1 && names[j] > name) {
			names[j + 1] = names[j]
			j--
		}
		names[j + 1] = name
	}
	if (mode == "goals") {
		for (i = 1; i <= count; i++) {
			print names[i]
		}
	} else if (mode == "help") {
		if (topic == "") {
			topic = "all"
		}
		if (topic !~ /^(common|all|blog|build|publish|quality|authoring|projects|maintenance)$/ && ! (topic in descriptions)) {
			print("\346\234\252\347\237\245\345\270\256\345\212\251\344\270\273\351\242\230\357\274\232" topic) > "/dev/stderr"
			exit 2
		}
		print "\347\224\250\346\263\225\357\274\232make <\345\221\275\344\273\244> [\345\217\230\351\207\217=\345\200\274]"
		if (topic == "blog" || topic == "common" || topic == "all") {
			print "\nBlog"
			for (i = 1; i <= blogCount; i++) {
				name = blogNames[i]
				printf "  %-20s %s\n", name, descriptions[name]
			}
		}
		if (topic == "build" || topic == "all") {
			list("build", "\346\236\204\345\273\272\344\270\216\344\272\247\347\211\251")
		}
		if (topic == "publish" || topic == "all") {
			list("publish", "\345\217\221\345\270\203")
		}
		if (topic == "authoring" || topic == "all") {
			list("authoring", "\346\226\207\346\241\243\347\273\264\346\212\244")
		}
		if (topic == "quality" || topic == "all") {
			list("quality", "\346\243\200\346\237\245\344\270\216\347\273\237\350\256\241")
		}
		if (topic == "projects" || topic == "all") {
			list("projects", "\351\241\271\347\233\256\343\200\201\347\264\242\345\274\225\344\270\216\346\235\245\346\272\220")
		}
		if (topic == "maintenance" || topic == "all") {
			list("maintenance", "\347\273\264\346\212\244")
		}
		if (topic in descriptions && topic !~ /^(blog|build|publish|projects)$/) {
			printf "\n  %-20s %s\n", topic, descriptions[topic]
		}
	} else {
		printf("unknown make target listing mode: %s\n", mode) > "/dev/stderr"
		exit 2
	}
	if (invalid) {
		exit 1
	}
}

function list(group, title, i)
{
	print "\n" title "\357\274\232"
	for (i = 1; i <= count; i++) {
		if (groups[names[i]] == group) {
			printf "  %-20s %s\n", names[i], descriptions[names[i]]
		}
	}
}
